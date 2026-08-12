'use strict';

const PUBLIC_RPC_URL = 'https://api.mainnet-beta.solana.com';
const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_SLOT_LAG = 150;

function withTimeout(promise, timeoutMs = DEFAULT_TIMEOUT_MS, label = 'RPC request') {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs} ms.`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function probe(connection, timeoutMs, label) {
  return withTimeout(connection.getSlot('confirmed'), timeoutMs, label);
}

async function chooseRpcConnection({
  rpcUrl,
  publicRpcUrl = PUBLIC_RPC_URL,
  createConnection,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxSlotLag = DEFAULT_MAX_SLOT_LAG,
}) {
  const configured = createConnection(rpcUrl);
  const publicFallback = createConnection(publicRpcUrl);
  const [configuredResult, publicResult] = await Promise.allSettled([
    probe(configured, timeoutMs, 'Configured RPC probe'),
    probe(publicFallback, timeoutMs, 'Public RPC probe'),
  ]);

  if (configuredResult.status === 'fulfilled') {
    if (publicResult.status !== 'fulfilled') {
      return { connection: configured, source: 'configured', rpcUrl, slot: configuredResult.value, reason: '' };
    }
    const lag = publicResult.value - configuredResult.value;
    if (lag <= maxSlotLag) {
      return { connection: configured, source: 'configured', rpcUrl, slot: configuredResult.value, reason: '' };
    }
    return {
      connection: publicFallback,
      source: 'public-fallback',
      rpcUrl: publicRpcUrl,
      slot: publicResult.value,
      reason: `Configured RPC is ${lag} slots behind the public RPC.`,
    };
  }

  if (publicResult.status === 'fulfilled') {
    return {
      connection: publicFallback,
      source: 'public-fallback',
      rpcUrl: publicRpcUrl,
      slot: publicResult.value,
      reason: configuredResult.reason?.message || String(configuredResult.reason),
    };
  }

  throw new Error(
    `Configured RPC failed (${configuredResult.reason?.message || configuredResult.reason}); `
    + `public RPC fallback also failed (${publicResult.reason?.message || publicResult.reason}).`,
  );
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  PUBLIC_RPC_URL,
  chooseRpcConnection,
  withTimeout,
};
