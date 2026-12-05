'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { buildWindowsInstallerScript, isNewerVersion, quotePowerShell, sameLockedDependencies, waitForInstallerReady } = require('../lib/updater');

test('quotes apostrophes in PowerShell literal strings', () => {
  assert.equal(quotePowerShell("C:\\Viktor's App"), "'C:\\Viktor''s App'");
});

const windowsInstall = {
  sourcePath: 'C:\\Temp\\source',
  destinationPath: 'C:\\Apps\\Batch Sender',
  stagingPath: 'C:\\Temp\\stage',
  logPath: 'C:\\Logs\\updater.log',
  readyPath: 'C:\\Temp\\stage\\installer.ready',
  parentPid: 1234,
  expectedVersion: '0.1.23',
};

test('Windows installer signals readiness, waits for exit, and updates the manifest before restarting', () => {
  const script = buildWindowsInstallerScript({ ...windowsInstall, replaceDependencies: false });

  const readyIndex = script.indexOf('Set-Content -LiteralPath $readyPath');
  const waitIndex = script.indexOf('while (Get-Process -Id $parentPid');
  const copyIndex = script.indexOf('Copy-UpdateDirectory $source $destination');
  const verifyIndex = script.indexOf('$installedVersion -ne $expectedVersion');
  const launchIndex = script.indexOf('Start-Process -FilePath $electron');

  assert.ok(readyIndex >= 0 && readyIndex < waitIndex && waitIndex < copyIndex);
  assert.ok(copyIndex < verifyIndex && verifyIndex < launchIndex);
  assert.match(script, /\$replaceDependencies = \$false/);
  assert.match(script, /if \(\$replaceDependencies\) \{\r\n\s+Copy-UpdateDirectory/);
  assert.match(script, /'\/XD', 'node_modules', '\/XF', 'package.json'/);
  assert.match(script, /if \(\$LASTEXITCODE -ge 8\)/);
  assert.match(script, /Update failed:/);
  assert.match(script, /\$restarted\.WaitForExit\(2000\)/);
  assert.doesNotMatch(script, /wscript\.exe|launch-batch-sender\.vbs/);
  assert.doesNotMatch(script, /npm\.cmd.*start/);
});

test('Windows installer can replace staged dependencies when the lock changes', () => {
  const script = buildWindowsInstallerScript({ ...windowsInstall, replaceDependencies: true });
  assert.match(script, /\$replaceDependencies = \$true/);
});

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

test('installer startup waits for readiness and reports an early exit', async (t) => {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-sender-boot-test-'));
  t.after(() => fs.rmSync(staging, { recursive: true, force: true }));
  const readyPath = path.join(staging, 'installer.ready');
  const logPath = path.join(staging, 'updater.log');
  const helper = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: t.mock.fn() });
  const waiting = waitForInstallerReady(helper, readyPath, logPath);
  fs.writeFileSync(readyPath, '0.1.23');
  await waiting;
  assert.equal(helper.kill.mock.callCount(), 0);

  helper.exitCode = 1;
  await assert.rejects(waitForInstallerReady(helper, readyPath, logPath), /exited before it was ready.*updater\.log/);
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
