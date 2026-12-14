'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { isNewerVersion, sameLockedDependencies, startWindowsInstaller } = require('../lib/updater');

test('version-only changes reuse the existing dependency tree', () => {
  const currentLock = require('../package-lock.json');
  const versionOnly = structuredClone(currentLock);
  versionOnly.version = '0.1.24';
  versionOnly.packages[''].version = '0.1.24';
  assert.equal(sameLockedDependencies(currentLock, versionOnly), true);

  versionOnly.packages['node_modules/electron'].integrity = 'changed';
  assert.equal(sameLockedDependencies(currentLock, versionOnly), false);
  assert.equal(sameLockedDependencies(currentLock, {}), false);
});

test('only newer archives are eligible for installation', () => {
  assert.equal(isNewerVersion('0.1.23', '0.1.22'), true);
  assert.equal(isNewerVersion('0.1.22', '0.1.22'), false);
  assert.equal(isNewerVersion('0.1.99', '0.2.0'), false);
});

function fixture(t, replaceDependencies) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "Batch Sender's test-"));
  const stagingPath = path.join(root, 'staging');
  const sourcePath = path.join(stagingPath, 'new');
  const destinationPath = path.join(root, 'installed app');
  const logPath = path.join(root, 'updater.log');
  for (const dir of [sourcePath, destinationPath]) fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  fs.writeFileSync(path.join(sourcePath, 'package.json'), JSON.stringify({ version: '0.1.26', main: 'launch.cjs' }));
  fs.writeFileSync(path.join(destinationPath, 'package.json'), '{"version":"0.1.25"}');
  return { sourcePath, destinationPath, stagingPath, logPath, readyPath: path.join(stagingPath, 'ready'),
    expectedVersion: '0.1.26', parentPid: process.pid, replaceDependencies };
}

for (const replaceDependencies of [false, true]) {
  test(`detached installer waits for app exit, ${replaceDependencies ? 'updates' : 'retains'} dependencies, and relaunches`, async (t) => {
    const config = fixture(t, replaceDependencies);
    const { destinationPath, sourcePath } = config;
    const runtimeRoot = replaceDependencies ? sourcePath : destinationPath;
    const runtimeDir = path.join(runtimeRoot, 'node_modules', 'electron', 'dist');
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.copyFileSync(process.execPath, path.join(runtimeDir, 'electron.exe'));
    fs.mkdirSync(path.join(destinationPath, '.git'));
    fs.writeFileSync(path.join(destinationPath, '.git', 'keep'), 'local checkout');
    fs.writeFileSync(path.join(sourcePath, 'launch.cjs'), `
      require('node:fs').writeFileSync('launched', JSON.stringify([process.cwd(), process.env.ELECTRON_RUN_AS_NODE ?? null]));
      setTimeout(() => {}, 2400);
    `);
    const parent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    t.after(() => parent.kill());
    await once(parent, 'spawn');
    config.parentPid = parent.pid;
    await startWindowsInstaller(config, process.execPath);
    assert.ok(fs.existsSync(config.readyPath));
    assert.equal(JSON.parse(fs.readFileSync(path.join(destinationPath, 'package.json'))).version, '0.1.25');
    const exited = once(parent, 'exit');
    parent.kill();
    await exited;
    const deadline = Date.now() + 15000;
    while (fs.existsSync(config.stagingPath) && Date.now() < deadline) await delay(50);
    assert.equal(fs.existsSync(config.stagingPath), false, fs.readFileSync(config.logPath, 'utf8'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(destinationPath, 'package.json'))).version, '0.1.26');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(destinationPath, 'launched'))), [destinationPath, null]);
    assert.ok(fs.existsSync(path.join(destinationPath, '.git', 'keep')));
    // Allow the stand-in executable to exit before its Windows fixture directory is removed.
    await delay(500);
  });
}

test('installer startup failure reaches the dialog and leaves the installed version intact', async (t) => {
  const config = fixture(t, false);
  fs.writeFileSync(config.logPath, 'previous attempt failed');
  await assert.rejects(startWindowsInstaller(config, process.execPath), (error) => {
    assert.match(error.message, /Update failed:.*electron\.exe/s);
    assert.ok(error.message.includes(config.logPath));
    assert.doesNotMatch(error.message, /previous attempt/);
    return true;
  });
  assert.equal(fs.existsSync(config.readyPath), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(config.destinationPath, 'package.json'))).version, '0.1.25');
});

test('update preparation explicitly installs and verifies the Electron binary', () => {
  const mainSource = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
  assert.match(mainSource, /runCommand\('node', \[path\.join\(sourcePath, 'node_modules', 'electron', 'install\.js'\)\]/);
  assert.match(mainSource, /'electron', 'dist', 'electron\.exe'/);
  assert.match(mainSource, /Electron binary installation did not produce electron\.exe/);
});

test('desktop shortcut targets Electron directly', () => {
  const shortcutSource = fs.readFileSync(path.join(__dirname, '..', 'create-desktop-shortcut.vbs'), 'utf8');
  assert.match(shortcutSource, /node_modules\\electron\\dist\\electron\.exe/);
  assert.doesNotMatch(shortcutSource, /wscript\.exe|launch-batch-sender\.vbs/);
});
