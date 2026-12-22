// Builds the Windows installer:  npm run dist
// Builds it AND publishes it as a GitHub release (installed copies update themselves):  npm run release
//
// 1. turns helper/server.py into a standalone pulse-helper.exe (PyInstaller; reused when unchanged)
// 2. packs Pulse's own code into core.asar, and lists every file of it and the helper with its hash
// 3. packages the launcher (launcher/) with electron-builder into "Pulse-Setup-x.y.z.exe",
//    carrying core.asar and the helper as the first copy of Pulse
// 4. on release: uploads the installer (new installs, and updates that need a new Electron or
//    launcher), then only the files that changed since the last release plus pulse-manifest.json,
//    which installed copies use to update file by file
//
// Test builds:  node scripts/build.js --dir --out <folder>   (an unpacked app, no installer)
// Work happens under %LOCALAPPDATA%\Pulse to stay clear of Windows' 260-character path limit.
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { makeIconPng } = require('../icon');
const delta = require('./delta');

const ROOT = path.join(__dirname, '..');
const WORK = path.join(process.env.LOCALAPPDATA, 'Pulse');
const PY = path.join(WORK, 'venv', 'Scripts', 'python.exe');
const PYI = path.join(WORK, 'pyi');
const RELEASE = path.join(WORK, 'release');
const STAGE = path.join(WORK, 'stage');          // the launcher app, and the build tools
const CORE_STAGE = path.join(WORK, 'core-stage'); // Pulse's own code before packing
const CORE_OUT = path.join(WORK, 'core-out');     // core.asar + pulse-helper + core.json
const pkg = require('../package.json');
const PUBLISH = process.argv.includes('--publish');
const DIR_ONLY = process.argv.includes('--dir');
const OUT = process.argv.includes('--out') ? path.resolve(process.argv[process.argv.indexOf('--out') + 1]) : RELEASE;
const REPO = { owner: 'Santos4yu', repo: 'pulse' };
const REPO_ID = `${REPO.owner}/${REPO.repo}`;
const CORE_FILES = ['main.js', 'preload.js', 'edge-preload.js', 'svc-preload.js', 'icon.js', 'ytm-page.js'];
const LAUNCHER_FILES = ['main.js', 'boot.html', 'boot-preload.js'];
const PROTOCOL = Number(/const PROTOCOL = (\d+)/.exec(fs.readFileSync(path.join(ROOT, 'launcher', 'main.js'), 'utf8'))[1]);

function run(cmd, args, opts = {}) {
  console.log(`\n> ${path.basename(cmd)} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: ROOT, ...opts });
  if (r.status !== 0) { console.error(`failed (${r.status})`); process.exit(1); }
}
function npmInstall(dir, cmd = 'install', extra = []) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  console.log(`\n> npm ${cmd} ${extra.join(' ')} (${path.basename(dir)})`);
  const r = spawnSync(npm, [cmd, '--no-audit', '--no-fund', ...extra], { stdio: 'inherit', cwd: dir, shell: true });
  if (r.status !== 0) { console.error('npm install failed'); process.exit(1); }
}
function writeIfChanged(file, text) {
  const same = fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text;
  if (!same) fs.writeFileSync(file, text);
  return !same;
}
function hashDir(dir) {
  const h = crypto.createHash('sha256');
  for (const name of fs.readdirSync(dir).filter((n) => !n.startsWith('__pycache__')).sort()) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isFile()) h.update(name).update(fs.readFileSync(p));
  }
  return h.digest('hex');
}

async function main() {
  if (PUBLISH && !process.env.GH_TOKEN) {
    // use the GitHub sign-in this computer already has (gh auth login)
    const t = spawnSync('gh', ['auth', 'token'], { encoding: 'utf8', shell: true });
    if (t.status !== 0 || !t.stdout.trim()) { console.error('Sign in to GitHub first:  gh auth login'); process.exit(1); }
    process.env.GH_TOKEN = t.stdout.trim();
  }
  const tag = `v${pkg.version}`;
  if (PUBLISH) {
    // GitHub releases hang off a version tag: commit-free check, then tag and push it
    const git = (...a) => spawnSync('git', a, { encoding: 'utf8', cwd: ROOT });
    if (git('status', '--porcelain').stdout.trim()) { console.error('Commit your changes before releasing.'); process.exit(1); }
    if (!git('tag', '--list', tag).stdout.trim()) run('git', ['tag', tag]);
    run('git', ['push', 'origin', 'HEAD', tag]);
    // create the release first so the uploads below don't race to create it
    const have = spawnSync('gh', ['release', 'view', tag, '--repo', REPO_ID], { encoding: 'utf8', shell: true });
    if (have.status !== 0) run('gh', ['release', 'create', tag, '--repo', REPO_ID, '--title', `Pulse ${pkg.version}`,
      '--notes', 'Installed copies of Pulse update to this by themselves. New install: download Pulse-Setup and run it.']);
  }

  // 1) helper exe, rebuilt only when its source changed (so updates don't re-send it)
  const helperDist = path.join(PYI, 'dist', 'pulse-helper');
  const stampFile = path.join(PYI, 'helper.source');
  const helperHash = hashDir(path.join(ROOT, 'helper'));
  const helperSame = fs.existsSync(path.join(helperDist, 'pulse-helper.exe')) && fs.existsSync(stampFile) &&
    fs.readFileSync(stampFile, 'utf8') === helperHash && !process.argv.includes('--rebuild-helper');
  if (helperSame) {
    console.log('\nHelper unchanged: reusing the last build.');
  } else {
    if (!fs.existsSync(PY)) {
      console.log('Setting up Python environment…');
      run('python', ['-m', 'venv', path.join(WORK, 'venv')]);
    }
    run(PY, ['-m', 'pip', 'install', '-q', '--disable-pip-version-check', '-r', path.join(ROOT, 'helper', 'requirements.txt'), 'pyinstaller']);
    run(PY, ['-m', 'PyInstaller', '--noconfirm', '--clean', '--log-level', 'WARN',
      '--name', 'pulse-helper', '--console', '--collect-all', 'winrt',
      '--distpath', path.join(PYI, 'dist'), '--workpath', path.join(PYI, 'work'), '--specpath', PYI,
      path.join(ROOT, 'helper', 'server.py')]);
    fs.writeFileSync(stampFile, helperHash);
  }

  // 2) icon, and the uninstaller also removes the update copies
  const buildDir = path.join(WORK, 'buildres');
  fs.mkdirSync(buildDir, { recursive: true });
  fs.writeFileSync(path.join(buildDir, 'icon.png'), makeIconPng(256));
  fs.writeFileSync(path.join(buildDir, 'installer.nsh'), [
    '!macro customUnInstall',
    '  ${IfNot} ${isUpdated}',
    '    RMDir /r "$LOCALAPPDATA\\Pulse\\versions"',
    '    RMDir /r "$APPDATA\\pulse\\words"',        // the word timing model and the times it learned
    '  ${EndIf}',
    '!macroend', '',
  ].join('\r\n'));

  // 3) the launcher app, in a short folder (the installer tool can't open long paths); its
  //    node_modules also hold the build tools used below
  fs.mkdirSync(STAGE, { recursive: true });
  const nm = path.join(STAGE, 'node_modules');
  try { if (fs.lstatSync(nm).isSymbolicLink()) fs.unlinkSync(nm); } catch {}
  for (const f of [...CORE_FILES, 'package-lock.json']) fs.rmSync(path.join(STAGE, f), { force: true }); // left from older builds
  fs.rmSync(path.join(STAGE, 'renderer'), { recursive: true, force: true });
  fs.rmSync(path.join(STAGE, 'launcher'), { recursive: true, force: true });
  fs.mkdirSync(path.join(STAGE, 'launcher'));
  for (const f of LAUNCHER_FILES) fs.copyFileSync(path.join(ROOT, 'launcher', f), path.join(STAGE, 'launcher', f));
  // same name as before: Windows keeps Pulse's settings under that name
  const launcherPkg = { name: pkg.name, version: pkg.version, description: pkg.description, author: pkg.author,
    main: 'launcher/main.js', private: true, devDependencies: pkg.devDependencies };
  const launcherChanged = writeIfChanged(path.join(STAGE, 'package.json'), JSON.stringify(launcherPkg, null, 2) + '\n');
  if (launcherChanged || !fs.existsSync(path.join(nm, 'electron-builder'))) npmInstall(STAGE);
  const runtime = require(path.join(nm, 'electron', 'package.json')).version;
  const asar = require(path.join(nm, '@electron', 'asar'));

  // 4) Pulse's own code -> core.asar (with its one runtime library, electron-updater)
  fs.mkdirSync(CORE_STAGE, { recursive: true });
  for (const f of CORE_FILES) fs.copyFileSync(path.join(ROOT, f), path.join(CORE_STAGE, f));
  fs.rmSync(path.join(CORE_STAGE, 'renderer'), { recursive: true, force: true });
  fs.cpSync(path.join(ROOT, 'renderer'), path.join(CORE_STAGE, 'renderer'), { recursive: true });
  let coreChanged = writeIfChanged(path.join(CORE_STAGE, 'package.json'), fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  coreChanged = writeIfChanged(path.join(CORE_STAGE, 'package-lock.json'), fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8')) || coreChanged;
  if (coreChanged || !fs.existsSync(path.join(CORE_STAGE, 'node_modules', 'electron-updater'))) npmInstall(CORE_STAGE, 'ci', ['--omit=dev']); // exactly the versions in package-lock.json
  fs.rmSync(CORE_OUT, { recursive: true, force: true });
  fs.mkdirSync(CORE_OUT, { recursive: true });
  // createPackage resolves before the file is written out: wait for it to close before hashing it
  const packed = await asar.createPackage(CORE_STAGE, path.join(CORE_OUT, 'core.asar'));
  if (packed && !packed.closed) await new Promise((res, rej) => { packed.once('close', res); packed.once('error', rej); });
  fs.cpSync(helperDist, path.join(CORE_OUT, 'pulse-helper'), { recursive: true });
  const files = delta.describe(CORE_OUT);
  fs.writeFileSync(path.join(CORE_OUT, 'core.json'), JSON.stringify({ version: pkg.version, runtime, launcher: PROTOCOL, files }, null, 1));
  console.log(`\nPulse ${pkg.version}: core.asar ${(fs.statSync(path.join(CORE_OUT, 'core.asar')).size / 1048576).toFixed(1)} MB, ${files.length} files, Electron ${runtime}`);

  // 5) installer (or, for tests, just the unpacked app)
  const builder = require(path.join(nm, 'electron-builder'));
  await builder.build({
    projectDir: STAGE,
    targets: builder.Platform.WINDOWS.createTarget(DIR_ONLY ? 'dir' : 'nsis', builder.Arch.x64),
    publish: PUBLISH ? 'always' : 'never',
    config: {
      appId: 'app.pulse.player',
      productName: 'Pulse',
      copyright: 'Pulse',
      directories: { output: OUT, buildResources: buildDir },
      files: ['launcher/**', 'package.json'],
      extraResources: [{ from: CORE_OUT, to: 'core' }],
      win: { icon: path.join(buildDir, 'icon.png'), target: 'nsis' },
      nsis: {
        oneClick: false,
        perMachine: false,                 // installs for you only, no admin prompt
        allowToChangeInstallationDirectory: true,
        createDesktopShortcut: true,
        createStartMenuShortcut: true,
        shortcutName: 'Pulse',
        runAfterFinish: true,
        include: path.join(buildDir, 'installer.nsh'),
        artifactName: 'Pulse-Setup-${version}.${ext}',
      },
      asar: true,
      publish: [{ provider: 'github', owner: REPO.owner, repo: REPO.repo, releaseType: 'release' }],
    },
  });
  if (DIR_ONLY) { console.log(`\nUnpacked app ready: ${path.join(OUT, 'win-unpacked')}`); return; }

  const setup = path.join(OUT, `Pulse-Setup-${pkg.version}.exe`);
  const outDir = path.join(ROOT, 'dist');
  fs.mkdirSync(outDir, { recursive: true });
  fs.copyFileSync(setup, path.join(outDir, path.basename(setup)));
  console.log(`\nInstaller ready: dist\\${path.basename(setup)}`);

  if (PUBLISH) publishUpdate(tag, runtime, files);
}

// 6) file-by-file update: upload what changed since the last release, then the manifest (last,
//    so installed copies never see a manifest whose files aren't there yet)
function publishUpdate(tag, runtime, files) {
  const dir = path.join(WORK, 'delta', pkg.version);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  let prev = null;
  const list = spawnSync('gh', ['release', 'list', '--repo', REPO_ID, '--limit', '30', '--json', 'tagName,isDraft,createdAt'], { encoding: 'utf8' });
  const releases = list.status === 0 ? JSON.parse(list.stdout).filter((r) => !r.isDraft && r.tagName !== tag)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))) : [];
  for (const r of releases) {
    const got = spawnSync('gh', ['release', 'download', r.tagName, '--repo', REPO_ID, '--pattern', 'pulse-manifest.json', '--dir', path.join(dir, 'prev'), '--clobber'], { encoding: 'utf8' });
    if (got.status === 0) {
      prev = JSON.parse(fs.readFileSync(path.join(dir, 'prev', 'pulse-manifest.json'), 'utf8'));
      console.log(`\nComparing with ${r.tagName}`);
      break;
    }
  }
  const message = spawnSync('git', ['log', '-1', '--format=%B'], { encoding: 'utf8', cwd: ROOT }).stdout;
  const { manifest, uploads } = delta.release({
    coreDir: CORE_OUT, files, version: pkg.version, runtime, minLauncher: PROTOCOL, notes: delta.notesFrom(message), prev,
    urlFor: (name) => `https://github.com/${REPO_ID}/releases/download/${tag}/${name}`, outDir: path.join(dir, 'files'),
  });
  const bytes = uploads.reduce((n, f) => n + fs.statSync(f).size, 0);
  console.log(`Update: ${uploads.length} of ${files.length} files changed, ${(bytes / 1048576).toFixed(1)} MB to upload`);
  for (let i = 0; i < uploads.length; i += 20) run('gh', ['release', 'upload', tag, '--repo', REPO_ID, '--clobber', ...uploads.slice(i, i + 20)]);
  const mf = path.join(dir, 'pulse-manifest.json');
  fs.writeFileSync(mf, JSON.stringify(manifest, null, 1));
  run('gh', ['release', 'upload', tag, '--repo', REPO_ID, '--clobber', mf]);
  console.log(`\nPublished ${tag}: installed copies download ${(manifest.files.filter((f) => !prev || !prev.files.some((p) => p.sha256 === f.sha256)).reduce((n, f) => n + f.gz, 0) / 1048576).toFixed(1)} MB to update from the last release.`);
}

main().catch((e) => { console.error(e); process.exit(1); });
