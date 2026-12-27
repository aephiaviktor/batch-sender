'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { chooseRpcConnection, withTimeout } = require('../lib/rpc-fallback');

test('uses configured URLs for both web3 and crew without parallel probes', async (t) => {
  const calls = [];
  t.mock.method(global, 'fetch', async (url, init) => {
    calls.push([new URL(url).hostname, init.body]);
    return url.includes('one.') ? Response.json({ result: true }) : new Response('', { status: 503 });
  });
  const result = await chooseRpcConnection({
    rpcUrl: 'https://primary.invalid', rpcFallback1: 'https://one.invalid', rpcFallback2: 'https://two.invalid',
    createConnection: (_url, send) => ({ send }),
  });
  assert.equal(calls.length, 0);
  await result.connection.send(null, { body: 'signed' });
  await result.routedFetch(null, { body: 'proof' });
  assert.deepEqual(calls, [['primary.invalid', 'signed'], ['one.invalid', 'signed'], ['one.invalid', 'proof']]);
  assert.equal(result.source, 'Fallback 1');
});

test('withTimeout rejects a stalled operation', async () => {
  await assert.rejects(withTimeout(new Promise(() => {}), 5, 'Balance refresh'), /Balance refresh timed out/);
});
