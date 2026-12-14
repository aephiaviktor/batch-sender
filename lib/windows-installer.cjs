'use strict';

// This file is copied outside the installation and must run using only Node built-ins.
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

async function waitForExit(pid) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    await delay(250);
  }
  throw new Error('Batch Sender did not exit within 2 minutes.');
}

async function copyWithRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.cp(from, to, { recursive: true, verbatimSymlinks: true });
      return;
    } catch (error) {
      if (attempt === 6 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      await delay(1000);
    }
  }
}

async function restart(electron, destinationPath) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = spawn(electron, [destinationPath], {
    cwd: destinationPath, detached: true, stdio: 'ignore', env,
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, 2000);
    const fail = (error) => { clearTimeout(timer); reject(error); };
    app.once('error', fail);
    app.once('exit', (code, signal) => fail(new Error(`Restarted Electron exited with ${signal ?? code}.`)));
  });
  app.unref();
}

async function install(config) {
  const { sourcePath, destinationPath, readyPath, parentPid, expectedVersion, replaceDependencies } = config;
  const manifest = 'package.json';
  const versionAt = async (directory) => JSON.parse(await fs.readFile(path.join(directory, manifest), 'utf8')).version;
  const electronPath = path.join('node_modules', 'electron', 'dist', 'electron.exe');
  if (await versionAt(sourcePath) !== expectedVersion) throw new Error('Staged package version does not match the update.');
  await fs.access(path.join(replaceDependencies ? sourcePath : destinationPath, electronPath));
  await fs.access(destinationPath, fs.constants.W_OK);
  const entries = await fs.readdir(sourcePath);
  await fs.writeFile(readyPath, expectedVersion);
  await waitForExit(parentPid);
  console.log('Previous app exited. Installing staged update.');
  if (replaceDependencies) {
    await copyWithRetry(path.join(sourcePath, 'node_modules'), path.join(destinationPath, 'node_modules'));
  }
  for (const name of entries) {
    if (['.git', 'node_modules', manifest].includes(name)) continue;
    await copyWithRetry(path.join(sourcePath, name), path.join(destinationPath, name));
  }
  await fs.copyFile(path.join(sourcePath, manifest), path.join(destinationPath, manifest));
  if (await versionAt(destinationPath) !== expectedVersion) throw new Error('Installed package version does not match the update.');
  await restart(path.join(destinationPath, electronPath), destinationPath);
  console.log(`Restarted Batch Sender ${expectedVersion}.`);
  await fs.rm(config.stagingPath, { recursive: true, force: true, maxRetries: 3 })
    .catch((error) => console.error(`Could not remove staging folder: ${error.message}`));
}

async function main() {
  const config = JSON.parse(await fs.readFile(process.argv[2], 'utf8'));
  try {
    await install(config);
  } catch (error) {
    console.error(`Update failed: ${error.message}`);
    process.exitCode = 1;
    if (process.platform === 'win32' && await fs.stat(config.readyPath).catch(() => null)) {
      // The app has already handed off. Show the user the error even if it cannot restart.
      execFileSync('powershell.exe', ['-NoProfile', '-Command',
        'Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.MessageBox]::Show($env:BATCH_UPDATE_ERROR, "Batch Sender update failed")'],
      { windowsHide: true, env: { ...process.env, BATCH_UPDATE_ERROR: `${error.message}\n\nInstaller log: ${config.logPath}` } });
    }
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
