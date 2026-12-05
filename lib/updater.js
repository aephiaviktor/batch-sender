'use strict';

const fs = require('node:fs/promises');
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

async function waitForInstallerReady(helper, readyPath, logPath) {
  let spawnError;
  helper.once('error', (error) => { spawnError = error; });
  const deadline = Date.now() + 15_000;
  try {
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (helper.exitCode !== null || helper.signalCode !== null) {
        throw new Error('The Windows installer exited before it was ready.');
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

function quotePowerShell(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function buildWindowsInstallerScript({ sourcePath, destinationPath, stagingPath, logPath, readyPath, parentPid, expectedVersion, replaceDependencies }) {
  const quote = quotePowerShell;
  return [
    "$ErrorActionPreference = 'Stop'",
    `$source = ${quote(sourcePath)}`,
    `$destination = ${quote(destinationPath)}`,
    `$staging = ${quote(stagingPath)}`,
    `$logPath = ${quote(logPath)}`,
    `$readyPath = ${quote(readyPath)}`,
    `$parentPid = ${Number(parentPid)}`,
    `$expectedVersion = ${quote(expectedVersion)}`,
    `$replaceDependencies = ${replaceDependencies ? '$true' : '$false'}`,
    'function Write-UpdaterLog([string]$message) {',
    "  Add-Content -LiteralPath $logPath -Value (\"$(Get-Date -Format o) $message\") -Encoding UTF8",
    '}',
    'function Copy-UpdateDirectory([string]$from, [string]$to, [string[]]$filters) {',
    '  & robocopy.exe $from $to /E /IS /IT /R:6 /W:2 /NP @filters | Out-Null',
    '  if ($LASTEXITCODE -ge 8) { throw "Robocopy failed with exit code $LASTEXITCODE while updating $to." }',
    '}',
    'try {',
    '  New-Item -ItemType Directory -Path (Split-Path -Parent $logPath) -Force | Out-Null',
    "  Write-UpdaterLog \"Starting update to $expectedVersion from parent PID $parentPid.\"",
    '  Set-Content -LiteralPath $readyPath -Value $expectedVersion -Encoding ASCII',
    '  $deadline = (Get-Date).AddMinutes(2)',
    '  while (Get-Process -Id $parentPid -ErrorAction SilentlyContinue) {',
    "    if ((Get-Date) -ge $deadline) { throw 'Batch Sender did not exit within 2 minutes.' }",
    '    Start-Sleep -Milliseconds 500',
    '  }',
    "  Write-UpdaterLog 'Previous app process exited; copying staged update.'",
    '  if ($replaceDependencies) {',
    "    Copy-UpdateDirectory (Join-Path $source 'node_modules') (Join-Path $destination 'node_modules') @()",
    '  }',
    "  $electron = Join-Path $destination 'node_modules\\electron\\dist\\electron.exe'",
    "  if (-not (Test-Path -LiteralPath $electron -PathType Leaf)) { throw 'Electron binary is missing after update.' }",
    "  Copy-UpdateDirectory $source $destination @('/XD', 'node_modules', '/XF', 'package.json')",
    "  $installedManifest = Join-Path $destination 'package.json'",
    "  Copy-Item -LiteralPath (Join-Path $source 'package.json') -Destination $installedManifest -Force",
    '  $installedVersion = (Get-Content -LiteralPath $installedManifest -Raw | ConvertFrom-Json).version',
    '  if ($installedVersion -ne $expectedVersion) { throw "Installed version is $installedVersion; expected $expectedVersion." }',
    "  Write-UpdaterLog \"Installed version $installedVersion; restarting Electron directly.\"",
    "  $restarted = Start-Process -FilePath $electron -ArgumentList @(\"`\"$destination`\"\") -WorkingDirectory $destination -PassThru",
    "  if ($restarted.WaitForExit(2000)) { throw \"Restarted Electron exited with code $($restarted.ExitCode).\" }",
    "  Write-UpdaterLog 'Restarted Electron is running.'",
    '  Set-Location -LiteralPath $destination',
    '  Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue',
    '} catch {',
    '  $failure = $_.Exception.Message',
    '  try { Write-UpdaterLog "Update failed: $failure" } catch {}',
    '  if (Test-Path -LiteralPath $readyPath) {',
    '    Add-Type -AssemblyName System.Windows.Forms',
    '    [System.Windows.Forms.MessageBox]::Show("$failure`r`n`r`nInstaller log: $logPath", "Batch Sender update failed") | Out-Null',
    '  }',
    '  exit 1',
    '}',
  ].join('\r\n');
}

module.exports = { buildWindowsInstallerScript, isNewerVersion, quotePowerShell, sameLockedDependencies, waitForInstallerReady };
