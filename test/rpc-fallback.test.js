'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { chooseRpcConnection, withTimeout } = require('../lib/rpc-fallback');

test('uses the configured RPC when it is responsive and current', async () => {
  const connections = new Map([
    ['private', { getSlot: async () => 1_000 }],
    ['public', { getSlot: async () => 1_005 }],
  ]);
  const result = await chooseRpcConnection({
    rpcUrl: 'private', publicRpcUrl: 'public', createConnection: (url) => connections.get(url), timeoutMs: 50,
  });
  assert.equal(result.source, 'configured');
  assert.equal(result.connection, connections.get('private'));
});

test('falls back when the configured RPC times out', async () => {
  const connections = new Map([
    ['private', { getSlot: async () => new Promise(() => {}) }],
    ['public', { getSlot: async () => 1_005 }],
  ]);
  const result = await chooseRpcConnection({
    rpcUrl: 'private', publicRpcUrl: 'public', createConnection: (url) => connections.get(url), timeoutMs: 10,
  });
  assert.equal(result.source, 'public-fallback');
  assert.match(result.reason, /timed out/i);
});

test('falls back when the configured RPC is materially behind public RPC', async () => {
  const connections = new Map([
    ['private', { getSlot: async () => 800 }],
    ['public', { getSlot: async () => 1_005 }],
  ]);
  const result = await chooseRpcConnection({
    rpcUrl: 'private', publicRpcUrl: 'public', createConnection: (url) => connections.get(url), timeoutMs: 50, maxSlotLag: 150,
  });
  assert.equal(result.source, 'public-fallback');
  assert.match(result.reason, /205 slots behind/);
});

test('does not hide failure when both RPC endpoints fail', async () => {
  await assert.rejects(
    chooseRpcConnection({
      rpcUrl: 'private',
      publicRpcUrl: 'public',
      createConnection: () => ({ getSlot: async () => { throw new Error('offline'); } }),
      timeoutMs: 50,
    }),
    /Configured RPC failed.*public RPC fallback also failed/i,
  );
});

test('withTimeout rejects a stalled operation', async () => {
  await assert.rejects(withTimeout(new Promise(() => {}), 5, 'Balance refresh'), /Balance refresh timed out/);
});
