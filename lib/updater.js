'use strict';

const fs = require('node:fs/promises');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { isDeepStrictEqual } = require('node:util');

function sameLockedDependencies(currentLock, nextLock) {
  function withoutAppVersion(lock) {
    const { version, packages, ...metadata } = lock;
    const { '': appPackage, ...dependencies } = packages;
    const { version: appVersion, ...appMetadata } = appPackage;
    return { ...metadata, packages: { '': appMetadata, ...dependencies } };
  }

  if (!currentLock?.packages?.[''] || !nextLock?.packages?.['']) return false;
  return isDeepStrictEqual(withoutAppVersion(currentLock), withoutAppVersion(nextLock));
}

function isNewerVersion(candidate, current) {
  const currentParts = current.split('.').map(Number);
  const candidateParts = candidate.split('.').map(Number);
  const firstDifference = candidateParts.findIndex((part, index) => part !== currentParts[index]);
  return firstDifference !== -1 && candidateParts[firstDifference] > currentParts[firstDifference];
}

async function waitForInstallerReady(helper, readyPath, logPath, logStart) {
  let spawnError;
  helper.once('error', (error) => { spawnError = error; });
  const deadline = Date.now() + 15_000;
  try {
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (helper.exitCode !== null || helper.signalCode !== null) {
        const log = await fs.open(logPath, 'r');
        let output;
        try {
          const end = (await log.stat()).size;
          const start = Math.max(logStart, end - 2048);
          const buffer = Buffer.alloc(Math.max(0, end - start));
          const { bytesRead } = await log.read(buffer, 0, buffer.length, start);
          output = buffer.toString('utf8', 0, bytesRead).trim();
        } finally {
          await log.close();
        }
        throw new Error(output || `Windows installer exited with ${helper.signalCode ?? helper.exitCode} before startup.`);
      }
      try {
        await fs.access(readyPath);
        return;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await delay(100);
    }
    throw new Error('The Windows installer did not start within 15 seconds.');
  } catch (error) {
    helper.kill();
    throw new Error(`${error.message} Installer log: ${logPath}`, { cause: error });
  }
}

async function startWindowsInstaller(config, runtime) {
  const scriptPath = path.join(config.stagingPath, 'windows-installer.cjs');
  const configPath = path.join(config.stagingPath, 'install.json');
  await fs.copyFile(path.join(__dirname, 'windows-installer.cjs'), scriptPath);
  await fs.writeFile(configPath, JSON.stringify(config));
  const log = await fs.open(config.logPath, 'a');
  try {
    await log.writeFile(`\n${new Date().toISOString()} Starting installer for ${config.expectedVersion}.\n`);
    const logStart = (await log.stat()).size;
    const helper = spawn(runtime, [scriptPath, configPath], {
      cwd: path.dirname(config.stagingPath),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      detached: true,
      windowsHide: true,
      stdio: ['ignore', log.fd, log.fd],
    });
    await waitForInstallerReady(helper, config.readyPath, config.logPath, logStart);
    helper.unref();
  } finally {
    await log.close();
  }
}

module.exports = { isNewerVersion, sameLockedDependencies, startWindowsInstaller };
