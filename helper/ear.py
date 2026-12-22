"""
Exact word timing, the helper's side: hands the sound of the song that is
playing to the matcher (words.py, its own process), keeps the word times it
finds, and fetches the model it needs when you turn the feature on.

Nothing that is heard is stored or sent anywhere: only word times are kept.
"""
import hashlib
import json
import os
import queue
import subprocess
import sys
import threading
import time
import urllib.request

import numpy as np

import words

# Meta's Omnilingual ASR CTC 300M (Apache-2.0), 8-bit ONNX, pinned to one exact version
REPO = "https://huggingface.co/SajayR/omniasr-ctc-300m-forced-aligner/resolve/3bf7ccf2e5215a7ae70e3d64442732c6cbdde945/"
FILES = [   # saved as, path there, bytes, sha256
    ("vocab.json", "vocab.json", 134444, "13692bf30ce4491ff583b72b469a4ee7f6196d5c286136f7f7024dbbd9e44b7c"),
    ("model.onnx", "onnx/model_quantized.onnx", 366697972, "d71a6b19e0a5300682653028bb20552984ca96f23a0b827a641e6b88a4468716"),
]
PIECE = 2.0             # seconds of sound handed over at a time
IDLE = 240              # stop the matcher after this long without a song to learn


def song_hash(msg):
    h = hashlib.sha1()
    for part in [msg.get("key"), str(msg.get("id") or "")] + [l.get("text") or "" for l in msg.get("lines") or []]:
        h.update((part or "").encode("utf-8") + b"\0")
    return h.hexdigest()


class Ear:
    def __init__(self, folder, send, log):
        self.folder, self.send, self.log = folder, send, log      # send(message): to Pulse's screen, from any thread
        self.model = os.path.join(folder, "model")
        self.on, self.slow = False, False
        self.lock = threading.RLock()
        self.song, self.mark = None, None
        self.piece, self.count = [], 0
        self.proc, self.box, self.last = None, None, 0.0
        self.getting, self.stop_get, self.pct, self.error = False, False, 0, ""

    # ------------------------------------------------------------ switch + model
    def ready(self):
        return all(os.path.exists(os.path.join(self.model, n)) and os.path.getsize(os.path.join(self.model, n)) == size
                   for n, _, size, _ in FILES)

    def state(self):
        s = ("downloading" if self.getting else "ready" if self.ready() else "error" if self.error else "missing")
        return {"type": "words_state", "on": self.on, "state": s, "pct": self.pct, "error": self.error,
                "slow": self.slow, "mb": round(sum(f[2] for f in FILES) / 1e6)}

    def switch(self, on):
        with self.lock:
            self.on = bool(on)
        if not self.on:
            self.stop_get = True
            self.listen(None)
            self.quit()
        self.send(self.state())

    def fetch(self):
        with self.lock:
            if self.getting or self.ready():
                self.send(self.state())
                return
            self.getting, self.stop_get, self.error, self.pct = True, False, "", 0
        threading.Thread(target=self._fetch, daemon=True).start()

    def _fetch(self):
        total, before, shown = sum(f[2] for f in FILES), 0, -1
        try:
            os.makedirs(self.model, exist_ok=True)
            self.send(self.state())
            for name, path, size, sha in FILES:
                out, part = os.path.join(self.model, name), os.path.join(self.model, name + ".part")
                if not (os.path.exists(out) and os.path.getsize(out) == size):
                    h, have = hashlib.sha256(), 0
                    if os.path.exists(part) and os.path.getsize(part) < size:      # carry on where it stopped
                        with open(part, "rb") as f:
                            for b in iter(lambda: f.read(1 << 20), b""):
                                h.update(b)
                                have += len(b)
                    req = urllib.request.Request(REPO + path, headers={"User-Agent": "Pulse", **({"Range": f"bytes={have}-"} if have else {})})
                    with urllib.request.urlopen(req, timeout=30) as r:
                        if have and r.status != 206:
                            h, have = hashlib.sha256(), 0
                        with open(part, "ab" if have else "wb") as f:
                            while True:
                                if self.stop_get:
                                    raise InterruptedError
                                b = r.read(1 << 18)
                                if not b:
                                    break
                                f.write(b)
                                h.update(b)
                                have += len(b)
                                if have > size:
                                    break
                                self.pct = int((before + have) * 100 / total)
                                if self.pct != shown:
                                    shown = self.pct
                                    self.send(self.state())
                    if have != size or h.hexdigest() != sha:
                        if have >= size:
                            os.remove(part)             # complete but not the right file: start clean next time
                        raise ValueError("the download was incomplete")
                    os.replace(part, out)
                before += size
        except InterruptedError:
            pass
        except Exception as e:
            self.log("word timing download:", e)
            self.error = "The download stopped. Check the internet connection and try again."
        with self.lock:
            self.getting = False
        self.send(self.state())

    def remove(self):
        """Give the space back."""
        self.switch(False)
        for name, _, _, _ in FILES:
            for p in (name, name + ".part"):
                try:
                    os.remove(os.path.join(self.model, p))
                except OSError:
                    pass
        self.send(self.state())

    # --------------------------------------------------------------- the song
    def file(self, h):
        return os.path.join(self.folder, "songs", h + ".json")

    def load(self, h):
        try:
            with open(self.file(h), encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return None

    def listen(self, msg):
        """A song started (or none): send what is known about its words, and learn the rest."""
        with self.lock:
            self.flush()
            old, self.song, self.mark = self.song, None, None
            if old and old["learning"] and self.box:
                self.box.put(({"cmd": "end"}, None))
            if not msg or not msg.get("lines"):
                return
            h = song_hash(msg)
            known = self.load(h)
            self.song = {"hash": h, "msg": msg, "begun": False,
                         "learning": not (known and (known.get("gave_up", 0) >= 2 or (known.get("full") and msg.get("steady"))))}
        if known and known.get("lines"):
            self.send({"type": "words", "key": msg["key"], "id": msg.get("id"), "saved": True,
                       "shift": known["shift"], "lines": known["lines"]})

    def at(self, msg):
        """Where the song is: `pos` seconds in at the moment `ts` (ms)."""
        with self.lock:
            if not self.song or msg.get("key") != self.song["msg"]["key"]:
                return
            self.mark = (float(msg["pos"]), float(msg["ts"]) / 1000) if msg.get("playing") else None
            if not self.mark:
                self.flush()

    def hear(self, x, rate, ts):
        """From the audio thread: mono sound that ended at the moment `ts`."""
        if self.proc and time.time() - self.last > IDLE:
            self.quit()
        if not self.on or self.slow or not self.song or not self.song["learning"]:
            return
        with self.lock:
            if not self.mark or not self.song or not 0 <= ts - self.mark[1] < 2.5:
                self.flush()
                return
            start = self.mark[0] + ts - self.mark[1] - len(x) / rate
            self.piece.append((start - self.count / rate, x.astype(np.float32), rate))
            self.count += len(x)
            if self.count >= PIECE * rate:
                self.flush()

    def flush(self):
        piece, self.piece, self.count = self.piece, [], 0
        if not piece or not self.song or sum(len(p[1]) for p in piece) < 0.3 * piece[0][2] or not self.ready():
            return
        # every block says when the piece began, a little early or late: the middle one is right
        pos = float(np.median([p[0] for p in piece]))
        self.start()
        if not self.song["begun"]:
            self.song["begun"] = True
            m = self.song["msg"]
            self.box.put(({"cmd": "begin", "key": m["key"], "id": m.get("id"), "hash": self.song["hash"], "steady": bool(m.get("steady")),
                           "dur": m.get("dur"), "shift": m.get("shift"), "lines": [{"t": l["t"], "text": l.get("text") or ""} for l in m["lines"]]}, None))
        self.box.put(({"cmd": "audio", "pos": pos, "rate": piece[0][2]}, np.concatenate([p[1] for p in piece]).tobytes()))
        self.last = time.time()

    # -------------------------------------------------------------- the matcher
    def start(self):
        if self.proc and self.proc.poll() is None:
            return
        cmd = [sys.executable] + ([] if getattr(sys, "frozen", False) else ["-u", os.path.join(os.path.dirname(os.path.abspath(__file__)), "server.py")])
        self.proc = subprocess.Popen(cmd + ["--words", self.model], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     creationflags=subprocess.CREATE_NO_WINDOW | subprocess.BELOW_NORMAL_PRIORITY_CLASS)
        self.box = queue.Queue()
        threading.Thread(target=self._feed, args=(self.proc, self.box), daemon=True).start()
        threading.Thread(target=self._results, args=(self.proc,), daemon=True).start()

    def quit(self):
        with self.lock:
            p, self.proc = self.proc, None
            if p and self.box:
                self.box.put((None, None))          # closes its input: it finishes and leaves
            if self.song:
                self.song["begun"] = False

    def _feed(self, proc, box):
        try:
            while True:
                msg, raw = box.get()
                if msg is None:
                    break
                words.write_msg(proc.stdin, msg, raw)
        except Exception:
            pass
        try:
            proc.stdin.close()
        except Exception:
            pass

    def _results(self, proc):
        while True:
            try:
                msg, _ = words.read_msg(proc.stdout)
            except Exception:
                msg = None
            if msg is None:
                break
            if msg["type"] == "slow":
                self.slow = True
                self.log("word timing: this PC can't keep up, resting")
                self.quit()
                self.send(self.state())
                continue
            try:
                self.keep(msg)
            except Exception as e:
                self.log("word timing:", e)
            if msg.get("lines"):
                self.send({k: msg[k] for k in ("type", "key", "id", "shift", "lines", "heard", "final")})
        if proc is self.proc:                       # it stopped by itself: start afresh with the next song
            with self.lock:
                self.proc = None
                if self.song:
                    self.song["learning"] = False

    def keep(self, msg):
        """Save the word times. Every hearing can add lines the last one missed."""
        if not msg.get("final") and sum(l["ok"] for l in msg["lines"]) < msg["sung"]:
            return                                  # saved when the song ends, or once every line is in
        old = self.load(msg["hash"]) or {"shift": msg["shift"], "lines": [], "gave_up": 0}
        rec = {"v": 1, "key": msg["key"], "id": msg.get("id"), "shift": old["shift"], "gave_up": old.get("gave_up", 0), "full": old.get("full", False)}
        if not msg["lines"]:
            if msg["heard"] < 0.6:
                return
            rec["gave_up"] += 1                     # heard it through and couldn't follow it (very loud, or other words)
            rec["lines"] = old["lines"]
        else:
            if not old["lines"]:
                rec["shift"] = msg["shift"]
            # other apps report their position a bit differently each time: keep to the first hearing's clock
            d = 0.0 if msg.get("steady") else msg["shift"] - rec["shift"]
            lines = {l["i"]: l for l in old["lines"]}
            for l in msg["lines"]:
                if l["ok"] and (l["i"] not in lines or l["q"] >= lines[l["i"]]["q"]):
                    lines[l["i"]] = {**l, "e": round(l["e"] - d, 2), "w": [[c, round(t - d, 2)] for c, t in l["w"]]}
            rec["lines"] = [lines[i] for i in sorted(lines)]
            rec["gave_up"] = 0
            rec["full"] = len(lines) >= 0.97 * msg["sung"] or (msg["heard"] > 0.85 and len(lines) >= 0.8 * msg["sung"])
        os.makedirs(os.path.join(self.folder, "songs"), exist_ok=True)
        path = self.file(msg["hash"])
        with open(path + ".tmp", "w", encoding="utf-8") as f:
            json.dump(rec, f, ensure_ascii=False, separators=(",", ":"))
        os.replace(path + ".tmp", path)
