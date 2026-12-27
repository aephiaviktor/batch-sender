'use strict';

const { createRouter } = require('./ordered-rpc');
const router = createRouter({ timeoutMs: 9000 });
const DEFAULT_TIMEOUT_MS = 12000;

function withTimeout(promise, timeoutMs = DEFAULT_TIMEOUT_MS, label = 'RPC request') {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs} ms.`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

function chooseRpcConnection({ rpcUrl, rpcFallback1, rpcFallback2, createConnection }) {
  const urls = [rpcUrl, rpcFallback1, rpcFallback2];
  const routedFetch = (_url, init) => router.request(urls, init);
  return {
    connection: createConnection(rpcUrl, routedFetch),
    routedFetch,
    get source() { return router.status().active || 'Unavailable'; },
    get reason() { return router.status().lastSwitch?.reason || ''; },
  };
}

module.exports = { chooseRpcConnection, withTimeout, status: router.status, reset: router.reset };
