// Builds the Windows installer:  npm run dist
// Builds it AND publishes it as a GitHub release (installed copies update themselves):  npm run release
// 1. turns helper/server.py into a standalone pulse-helper.exe (PyInstaller)
// 2. packages the app with electron-builder into "Pulse Setup x.y.z.exe"
// Work happens under %LOCALAPPDATA%\Pulse to stay clear of Windows' 260-character path limit.
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { makeIconPng } = require('../icon');

const ROOT = path.join(__dirname, '..');
const WORK = path.join(process.env.LOCALAPPDATA, 'Pulse');
const PY = path.join(WORK, 'venv', 'Scripts', 'python.exe');
const PYI = path.join(WORK, 'pyi');
const RELEASE = path.join(WORK, 'release');
const pkg = require('../package.json');
const PUBLISH = process.argv.includes('--publish');
const REPO = { owner: 'Santos4yu', repo: 'pulse' };

function run(cmd, args) {
  console.log(`\n> ${path.basename(cmd)} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: ROOT });
  if (r.status !== 0) { console.error(`failed (${r.status})`); process.exit(1); }
}

async function main() {
  if (PUBLISH && !process.env.GH_TOKEN) {
    // use the GitHub sign-in this computer already has (gh auth login)
    const t = spawnSync('gh', ['auth', 'token'], { encoding: 'utf8', shell: true });
    if (t.status !== 0 || !t.stdout.trim()) { console.error('Sign in to GitHub first:  gh auth login'); process.exit(1); }
    process.env.GH_TOKEN = t.stdout.trim();
  }
  if (PUBLISH) {
    // GitHub releases hang off a version tag: commit-free check, then tag and push it
    const tag = `v${pkg.version}`;
    const git = (...a) => spawnSync('git', a, { encoding: 'utf8', cwd: ROOT });
    if (git('status', '--porcelain').stdout.trim()) { console.error('Commit your changes before releasing.'); process.exit(1); }
    if (!git('tag', '--list', tag).stdout.trim()) run('git', ['tag', tag]);
    run('git', ['push', 'origin', 'HEAD', tag]);
    // create the release first so the uploads below don't race to create it
    const have = spawnSync('gh', ['release', 'view', tag, '--repo', `${REPO.owner}/${REPO.repo}`], { encoding: 'utf8', shell: true });
    if (have.status !== 0) run('gh', ['release', 'create', tag, '--repo', `${REPO.owner}/${REPO.repo}`, '--title', `Pulse ${pkg.version}`,
      '--notes', 'Installed copies of Pulse update to this by themselves. New install: download Pulse-Setup and run it.']);
  }
  if (!fs.existsSync(PY)) {
    console.log('Setting up Python environment…');
    run('python', ['-m', 'venv', path.join(WORK, 'venv')]);
  }
  run(PY, ['-m', 'pip', 'install', '-q', '--disable-pip-version-check', '-r', path.join(ROOT, 'helper', 'requirements.txt'), 'pyinstaller']);

  // 1) helper exe
  run(PY, ['-m', 'PyInstaller', '--noconfirm', '--clean', '--log-level', 'WARN',
    '--name', 'pulse-helper', '--console', '--collect-all', 'winrt',
    '--distpath', path.join(PYI, 'dist'), '--workpath', path.join(PYI, 'work'), '--specpath', PYI,
    path.join(ROOT, 'helper', 'server.py')]);

  // 2) icon
  const buildDir = path.join(WORK, 'buildres');
  fs.mkdirSync(buildDir, { recursive: true });
  fs.writeFileSync(path.join(buildDir, 'icon.png'), makeIconPng(256));

  // 3) stage the app in a short folder (the installer tool can't open long paths)
  const STAGE = path.join(WORK, 'stage');
  fs.mkdirSync(STAGE, { recursive: true });
  const nm = path.join(STAGE, 'node_modules');
  try { if (fs.lstatSync(nm).isSymbolicLink()) fs.unlinkSync(nm); } catch {}
  for (const f of ['main.js', 'preload.js', 'edge-preload.js', 'svc-preload.js', 'icon.js', 'ytm-page.js']) fs.copyFileSync(path.join(ROOT, f), path.join(STAGE, f));
  fs.rmSync(path.join(STAGE, 'renderer'), { recursive: true, force: true });
  fs.cpSync(path.join(ROOT, 'renderer'), path.join(STAGE, 'renderer'), { recursive: true });
  const pkgChanged = !fs.existsSync(path.join(STAGE, 'package.json')) ||
    fs.readFileSync(path.join(STAGE, 'package.json'), 'utf8') !== fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');
  for (const f of ['package.json', 'package-lock.json']) {
    if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(STAGE, f));
  }
  if (pkgChanged || !fs.existsSync(path.join(nm, 'electron-builder'))) {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    console.log('\n> npm install (short build folder)');
    const r = spawnSync(npm, ['install', '--no-audit', '--no-fund'], { stdio: 'inherit', cwd: STAGE, shell: true });
    if (r.status !== 0) { console.error('npm install failed'); process.exit(1); }
  }

  // 4) installer
  const builder = require(path.join(nm, 'electron-builder'));
  await builder.build({
    projectDir: STAGE,
    targets: builder.Platform.WINDOWS.createTarget('nsis', builder.Arch.x64),
    publish: PUBLISH ? 'always' : 'never',
    config: {
      appId: 'app.pulse.player',
      productName: 'Pulse',
      copyright: 'Pulse',
      directories: { output: RELEASE, buildResources: buildDir },
      files: ['main.js', 'preload.js', 'edge-preload.js', 'svc-preload.js', 'icon.js', 'ytm-page.js', 'renderer/**', 'package.json'],
      extraResources: [{ from: path.join(PYI, 'dist', 'pulse-helper'), to: 'pulse-helper' }],
      win: { icon: path.join(buildDir, 'icon.png'), target: 'nsis' },
      nsis: {
        oneClick: false,
        perMachine: false,                 // installs for you only, no admin prompt
        allowToChangeInstallationDirectory: true,
        createDesktopShortcut: true,
        createStartMenuShortcut: true,
        shortcutName: 'Pulse',
        runAfterFinish: true,
        artifactName: 'Pulse-Setup-${version}.${ext}',
      },
      asar: true,
      publish: [{ provider: 'github', owner: REPO.owner, repo: REPO.repo, releaseType: 'release' }],
    },
  });

  const setup = path.join(RELEASE, `Pulse-Setup-${pkg.version}.exe`);
  const outDir = path.join(ROOT, 'dist');
  fs.mkdirSync(outDir, { recursive: true });
  fs.copyFileSync(setup, path.join(outDir, path.basename(setup)));
  console.log(`\nInstaller ready: dist\\${path.basename(setup)}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
