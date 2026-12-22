"""
Exact word timing: hears a song as it plays and finds when each word of its
lyrics is sung.

A speech model (Meta's Omnilingual ASR, CTC 300M, Apache-2.0) says every 20 ms
how much the sound is like each letter. The lyrics are already known, so the
question is only WHEN: the best path through all their letters, in order, with
each line kept near the time the lyrics give for it.

Runs as its own process (pulse-helper --words) at low priority, so the big
model is only in memory while it is needed. Sound comes in over stdin and is
thrown away as soon as it is scored; only the word times are kept.
"""
import json
import os
import struct
import sys
import time
import unicodedata

import numpy as np

FPS = 50                    # the model answers every 20 ms
CHUNK, BEFORE, AFTER = 8.0, 2.0, 1.0   # seconds scored at a time, and the context around them
SLACK = 1.5                 # a line may start this much off its given time
SURE, WORD_SURE = -1.5, -5.0            # scores a line, and a word, must beat to be trusted
TRUST = 0.3                 # share of the lines it must be sure of, else the lyrics are left alone
DOUBT = 0.5                 # an unsure word may be this far (s) from where it would be expected
FAR = -1e9


# --------------------------------------------------------------- the lyrics

def fold(c):
    return unicodedata.normalize("NFKD", c)[0]


def variants(c):
    """A letter with and without its accent: lyrics often leave accents out."""
    b = fold(c)
    out = {c, b}
    if b in "aeiou":
        out.add(unicodedata.normalize("NFC", b + "\u0301"))
    return out


def units(text):
    """Where the words of a line start: [(first letter, end, length to sing)]. Text
    written without spaces (Japanese, Chinese) counts letter by letter."""
    out, k = [], 0
    for w in text.split():
        k = text.index(w, k)
        real = [j for j, c in enumerate(w) if c.isalnum()]
        if real:
            if any("\u3040" <= c <= "\u9fff" for c in w):
                out += [(k + j, k + j + 1, 1.0) for j in real]
            else:
                v = sum(1 for j, c in enumerate(w) if fold(c.lower()) in "aeiouy" and (j == 0 or fold(w[j - 1].lower()) not in "aeiouy"))
                out.append((k + real[0], k + len(w), max(1, v) + 0.35 + (0.7 if w[-1] in ",;:.!?…" else 0)))
        k += len(w)
    return out


class Lyrics:
    """The lines as a row of states: blank, letter, blank, letter, ..."""

    def __init__(self, lines, vocab):
        self.lines = lines
        cols, at = [vocab["<pad>"], vocab["|"]], {}
        group = []                          # per known letter: its columns in the scores
        lab, line, char = [0], [-1], [-1]   # label 0 = blank, 1 = any letter, 2.. = a letter
        for i, l in enumerate(lines):
            text = l.get("text") or ""
            for k, ch in enumerate(text):
                c = ch.lower()
                if not c.isalnum() or len(c) != 1:
                    continue
                if c not in at:
                    ids = [vocab[v] for v in variants(c) if v in vocab] if not c.isdigit() else []
                    if ids:
                        group.append(list(range(len(cols), len(cols) + len(ids))))
                        cols += ids
                        at[c] = 1 + len(group)
                    else:
                        at[c] = 1            # digits are read out as words: any letter will do
                lab += [at[c], 0]
                line += [i, i]
                char += [k, -1]
        self.cols, self.group = np.array(cols), group
        self.lab, self.line, self.char = np.array(lab), np.array(line), np.array(char)
        isb = self.lab == 0
        self.skip = np.zeros(len(lab), bool)     # two different letters may touch without a blank
        self.skip[2:] = ~isb[2:] & ((self.lab[2:] != self.lab[:-2]) | (self.lab[2:] == 1))
        real = np.flatnonzero(~isb)
        self.heads = real[np.r_[True, self.line[real][1:] != self.line[real][:-1]]] if len(real) else real
        self.units = [units(l.get("text") or "") for l in lines]

    def scores(self, raw):
        """Model scores of the needed columns -> one column per label."""
        out = np.empty((len(raw), 2 + len(self.group)), np.float32)
        out[:, 0] = np.maximum(raw[:, 0], raw[:, 1])
        for n, g in enumerate(self.group):
            out[:, 2 + n] = np.logaddexp.reduce(raw[:, g], axis=1) if len(g) > 1 else raw[:, g[0]]
        out[:, 1] = out[:, 2:].max(axis=1) - 1.0 if self.group else -3.0
        return out


def windows(ly, shift, T, slack):
    """First and last frame in which each state may be sung."""
    n = len(ly.lines)
    t = np.array([l["t"] for l in ly.lines]) + shift
    nxt = np.append(t[1:], t[-1] + 12)
    lo = np.maximum(((t - slack) * FPS).astype(int), 0)
    hi = np.maximum(((nxt + slack) * FPS).astype(int), 1)
    lo, hi = np.maximum.accumulate(lo), np.maximum.accumulate(hi)
    a = np.where(ly.line < 0, 0, lo[np.clip(ly.line, 0, n - 1)])
    b = np.where(ly.line < 0, hi[0], hi[np.clip(ly.line, 0, n - 1)])
    b[-1] = max(T, b[-1])
    return a, b


def best_path(E, ly, shift=0.0, slack=SLACK, near=0.0):
    """(state per frame, score per frame) of the best way to sing the lyrics.
    near: how closely (seconds) a line should start at its given time."""
    T, S = len(E), len(ly.lab)
    heads = ly.heads                                        # the first letter of each line
    due = (np.array([ly.lines[i]["t"] for i in ly.line[heads]]) + shift) * FPS if near else None
    a, b = windows(ly, shift, T, slack)
    frames = np.arange(T)
    first = np.searchsorted(b, frames, side="left")         # states whose time is not over yet
    last = np.searchsorted(a, frames, side="right")         # states whose time has come
    first = np.minimum(first, last - 1)
    V = np.full(S + 2, FAR)                                 # two spare states in front
    V[2] = E[0, 0]
    if S > 1 and last[0] > 1:
        V[3] = E[0, ly.lab[1]]
    back = [None] * T
    lab, skip = ly.lab, ly.skip
    old = 0
    for t in range(1, T):
        p, q = first[t], last[t]
        stay, one = V[p + 2:q + 2], V[p + 1:q + 1]
        two = np.where(skip[p:q], V[p:q], FAR)
        if near:                                            # starting a line early or late costs
            h0, h1 = np.searchsorted(heads, (p, q))
            if h1 > h0:
                h = heads[h0:h1] - p
                cost = np.minimum(0.5 * ((t - due[h0:h1]) / (near * FPS)) ** 2, 12.0)
                one, two = one.copy(), two.copy()
                one[h] -= cost
                two[h] -= cost
        m = np.maximum(stay, one)
        k = (one > stay).astype(np.int8)
        k[two > m] = 2
        m = np.maximum(m, two) + E[t, lab[p:q]]
        if p > old:
            V[old + 2:p + 2] = FAR
            old = p
        V[p + 2:q + 2] = m
        back[t] = (p, k)
    s = first[-1] + int(np.argmax(V[first[-1] + 2:last[-1] + 2]))
    if V[s + 2] <= FAR / 2:
        return None, None
    path = np.empty(T, np.int32)
    for t in range(T - 1, 0, -1):
        path[t] = s
        p, k = back[t]
        s -= int(k[s - p])
    path[0] = s
    return path, E[frames, lab[path]]


# ---------------------------------------------------------------- the song

class Song:
    def __init__(self, msg, vocab):
        self.key, self.id, self.hash, self.steady = msg["key"], msg.get("id"), msg.get("hash"), bool(msg.get("steady"))
        self.ly = Lyrics(msg["lines"], vocab)
        end = msg["lines"][-1]["t"] + 30 if msg["lines"] else 30
        self.T = int(max(float(msg.get("dur") or 0) + 5, end) * FPS)
        self.E = np.zeros((self.T, 2 + len(self.ly.group)), np.float32)   # 0 = not heard: anything goes
        self.best = np.zeros(self.T, np.float32)
        self.heard = np.zeros(self.T, bool)
        self.base = self.shift = float(msg.get("shift") or 0)
        self.tried = 0                      # how much was heard at the last search

    def put(self, frame, raw, top):
        E = self.ly.scores(raw)
        a, b = max(0, frame), min(self.T, frame + len(E))
        if b <= a:
            return
        cut = slice(a - frame, b - frame)
        self.E[a:b], self.heard[a:b] = E[cut], True
        self.best[a:b] = np.maximum(top[cut], E[cut].max(axis=1))

    def trust(self, shift):
        """Lines placed with the lyrics moved by shift, and the share it is sure of."""
        T = int(np.flatnonzero(self.heard)[-1]) + 1
        path, sc = best_path(self.E[:T], self.ly, shift, SLACK, 0.6)
        rows = self.rows(path, sc) if path is not None else []
        return rows, sum(r["q"] > SURE for r in rows) / max(1, len(rows))

    def search(self):
        """The lyrics don't fit where they are: try them earlier and later (a music
        video with an intro, another cut of the song)."""
        self.tried = int(self.heard.sum())
        best = (0.0, None)
        for d in np.arange(-15.0, 30.1, 1.5):
            rows, sure = self.trust(self.base + d)
            if len(rows) >= 6 and sure > best[0]:
                best = (sure, self.base + d)
        return best

    def solve(self):
        """Place every line heard so far. First loosely, to learn how far off the
        lyrics are as a whole; then again with each line held near its own time."""
        if not self.heard.any():
            return None
        rows, sure = self.trust(self.shift)
        if len(rows) >= 6 and sure < TRUST and self.heard.sum() > max(35 * FPS, self.tried * 2):
            found, at = self.search()
            if found >= 0.5:
                self.shift = at
                rows, sure = self.trust(at)
        if len(rows) < 3 or sure < TRUST:
            return None
        off = lambda rs: [r["w"][0][1] - self.ly.lines[r["i"]]["t"] for r in rs]
        shift = float(np.median(off([r for r in rows if r["q"] > SURE])))
        T = int(np.flatnonzero(self.heard)[-1]) + 1
        path, sc = best_path(self.E[:T], self.ly, shift, 1.0, 0.3)
        if path is not None:
            rows = self.rows(path, sc)
        self.fill(rows, shift)
        self.shift = shift
        return rows, shift, sure

    def rows(self, path, sc):
        """Per line: when each word starts, and how sure that is (0 = certain)."""
        ly, out = self.ly, []
        lab, gap = ly.lab[path], sc - self.best[:len(path)]
        start, stop = np.full(len(ly.lab), -1), np.zeros(len(ly.lab), int)
        change = np.flatnonzero(np.r_[True, path[1:] != path[:-1]])
        start[path[change]], stop[path[change]] = change, np.r_[change[1:], len(path)]
        for i in range(len(ly.lines)):
            st = np.flatnonzero((ly.line == i) & (ly.lab != 0))
            if not len(st) or start[st].min() < 0:
                continue
            f0, f1 = start[st[0]], stop[st[-1]]
            if not self.heard[max(0, f0 - 10):min(self.T, f1 + 10)].all():
                continue                                    # part of it was not heard
            chars, w = ly.char[st], []
            for a, b, size in ly.units[i]:
                s = st[(chars >= a) & (chars < b)]
                fr = np.concatenate([np.arange(start[x], stop[x]) for x in s])
                w.append([int(a), start[s[0]] / FPS, float(gap[fr].mean()), size])
            mid = np.arange(f0, f1)[lab[f0:f1] != 0]
            out.append({"i": i, "q": float(gap[mid].mean()), "e": f1 / FPS, "w": w, "ok": True})
        return out

    def fill(self, rows, shift):
        """Words the model was unsure of go between the ones it was sure of, by their length."""
        for r in rows:
            i, w = r["i"], r["w"]
            t0 = self.ly.lines[i]["t"] + shift
            nx = self.ly.lines[i + 1]["t"] + shift if i + 1 < len(self.ly.lines) else t0 + 5
            pace = min(0.45, max(0.12, (nx - t0) * 0.9 / sum(x[3] for x in w)))
            at = np.cumsum([0] + [x[3] for x in w])          # place in the line, in syllables
            good = [k for k, x in enumerate(w) if x[2] > WORD_SURE]
            r["ok"] = len(good) * 2 >= len(w)
            for k, x in enumerate(w):
                if k in good:
                    continue
                a = max((g for g in good if g < k), default=None)
                b = min((g for g in good if g > k), default=None)
                if a is not None and b is not None:
                    est = w[a][1] + (w[b][1] - w[a][1]) * (at[k] - at[a]) / (at[b] - at[a])
                elif b is not None:
                    est = max(w[b][1] - (at[b] - at[k]) * pace, min(t0, w[b][1] - 0.1 * (b - k)))
                elif a is not None:
                    est = w[a][1] + (at[k] - at[a]) * pace
                else:
                    est = t0 + at[k] * pace
                if abs(x[1] - est) > DOUBT:
                    x[1] = est
            for k in range(1, len(w)):                       # words never run backwards
                w[k][1] = max(w[k][1], w[k - 1][1] + 0.04)


# --------------------------------------------------------------- the model

def to16k(x, rate):
    """Mono sound at any rate -> 16 kHz."""
    if rate == 16000 or not len(x):
        return x.astype(np.float32)
    n = int(np.ceil(len(x) / rate * 10)) * rate // 10       # whole tenths of a second
    y = np.zeros(n, np.float32)
    y[:len(x)] = x
    m = n * 16000 // rate
    f = np.fft.rfft(y)
    g = np.zeros(m // 2 + 1, f.dtype)
    k = min(len(f), len(g))
    g[:k] = f[:k]
    return (np.fft.irfft(g, m) * (m / n)).astype(np.float32)[:len(x) * 16000 // rate]


class Model:
    def __init__(self, folder):
        import onnxruntime as ort
        with open(os.path.join(folder, "vocab.json"), encoding="utf-8") as f:
            self.vocab = json.load(f)
        o = ort.SessionOptions()
        o.intra_op_num_threads = max(1, min(6, (os.cpu_count() or 4) // 3))
        o.inter_op_num_threads = 1
        o.add_session_config_entry("session.intra_op.allow_spinning", "0")
        self.net = ort.InferenceSession(os.path.join(folder, "model.onnx"), o, providers=["CPUExecutionProvider"])

    def hear(self, x16, cols):
        """Log chance of the wanted letters every 20 ms, and of the likeliest letter."""
        x = x16 / (np.abs(x16).max() + 1e-6) * 0.9
        x = np.concatenate([x, np.zeros(80, np.float32)])
        lg = self.net.run(None, {"input_values": x[None]})[0][0]
        top = lg.max(axis=1, keepdims=True)
        lg -= top
        tot = np.log(np.exp(lg).sum(axis=1, keepdims=True))
        return lg[:, cols] - tot, -tot[:, 0]


class Listener:
    """Puts the pieces of sound back together, scores them and places the words."""

    def __init__(self, model, send):
        self.model, self.send, self.song, self.late = model, send, None, 0
        self.reset()

    def reset(self):
        self.start, self.rate, self.buf, self.done = None, 0, np.zeros(0, np.float32), 0.0

    def begin(self, msg):
        self.finish()
        self.song = Song(msg, self.model.vocab)
        self.reset()

    def audio(self, pos, rate, x):
        """A piece of sound that starts at `pos` seconds into the song."""
        if not self.song:
            return
        if self.start is not None and (rate != self.rate or abs(self.start + len(self.buf) / rate - pos) > 0.15):
            self.score(True)
            self.reset()
        if self.start is None:
            self.start, self.rate, self.done = pos, rate, pos
        self.buf = np.concatenate([self.buf, x])
        while self.start + len(self.buf) / rate - self.done >= CHUNK + AFTER:
            self.score(False)

    def score(self, last):
        """Score the next stretch, with some sound before and after it as context."""
        if self.start is None:
            return
        end = self.start + len(self.buf) / self.rate
        a, b = self.done, end if last else self.done + CHUNK
        if b - a < 0.4:
            return
        s0, s1 = max(self.start, a - BEFORE), min(end, b + AFTER)
        x = self.buf[int((s0 - self.start) * self.rate):int((s1 - self.start) * self.rate)]
        if np.sqrt(np.mean(x * x)) > 3e-4:                 # not silence
            t0 = time.perf_counter()
            raw, top = self.model.hear(to16k(x, self.rate), self.song.ly.cols)
            k, n = int(round((a - s0) * FPS)), int(round((b - a) * FPS))
            self.song.put(int(round(a * FPS)), raw[k:k + n], top[k:k + n])
            if b - a > 4:                                  # a PC that can't keep up shouldn't try
                self.late = self.late + 1 if time.perf_counter() - t0 > 0.8 * (b - a) else 0
                if self.late >= 3:
                    self.send({"type": "slow"})
        self.done = b
        keep = int((b - BEFORE - self.start) * self.rate)
        if keep > 0:
            self.buf, self.start = self.buf[keep:], self.start + keep / self.rate
        if not last:
            self.place()

    def place(self, final=False):
        s = self.song
        got = s.solve() if len(s.ly.heads) else None
        if not got and not final:
            return
        rows, shift, sure = got or ([], s.base, 0)
        sung = sum(1 for u in s.ly.units if u)
        t = [l["t"] for l in s.ly.lines]
        a, b = int(max(0, t[0] + shift) * FPS), int((t[-1] + shift + 3) * FPS)
        self.send({"type": "words", "key": s.key, "id": s.id, "hash": s.hash, "steady": s.steady, "final": final,
                   "shift": round(shift, 3), "sure": round(sure, 2), "sung": sung, "heard": round(float(s.heard[a:b].mean()) if b > a else 0, 3),
                   "lines": [{"i": r["i"], "q": round(r["q"], 2), "ok": r["ok"], "e": round(r["e"], 2),
                              "w": [[x[0], round(x[1], 2)] for x in r["w"]]} for r in rows]})

    def finish(self):
        if self.song:
            self.score(True)
            if self.song.heard.any():
                self.place(True)
        self.song = None


# ------------------------------------------------------------- the process
# Messages both ways: 4 bytes length + JSON, then "n" bytes of sound if it says so.

def read_msg(f):
    h = f.read(4)
    if len(h) < 4:
        return None, None
    m = json.loads(f.read(struct.unpack("<I", h)[0]))
    return m, f.read(m["n"]) if m.get("n") else None


def write_msg(f, m, raw=None):
    if raw is not None:
        m = {**m, "n": len(raw)}
    d = json.dumps(m).encode()
    f.write(struct.pack("<I", len(d)) + d + (raw or b""))
    f.flush()


def main():
    folder = sys.argv[sys.argv.index("--words") + 1]
    src, out = sys.stdin.buffer, sys.stdout.buffer
    ear = None
    while True:
        msg, raw = read_msg(src)
        if msg is None:
            break
        if ear is None:
            ear = Listener(Model(folder), lambda m: write_msg(out, m))
        if msg["cmd"] == "begin":
            ear.begin(msg)
        elif msg["cmd"] == "audio":
            ear.audio(msg["pos"], msg["rate"], np.frombuffer(raw, np.float32))
        elif msg["cmd"] == "end":
            ear.finish()
    if ear:
        ear.finish()
