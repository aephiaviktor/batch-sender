'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ComputeBudgetProgram, Keypair, PublicKey } = require('@solana/web3.js');
const { PROGRAM_ID } = require('@metaplex-foundation/mpl-bubblegum');
const compression = require('@solana/spl-account-compression');
const { CREW_COLLECTION } = require('../lib/crew');

// Exercise the Electron IPC entry points with local wallets, offline RPC responses and a mock Ledger.
test('a later crew ownership change stops signing and preserves the earlier confirmation', async (t) => {
  const payer = Keypair.generate();
  const owner = payer.publicKey;
  const recipient = Keypair.generate().publicKey;
  const tree = Keypair.generate().publicKey;
  const ids = [], assets = new Map(), proofs = new Map();
  for (let i = 0; i < 4; i++) {
    const leaf = 32 * i;
    const nonce = Buffer.alloc(8);
    nonce.writeBigUInt64LE(BigInt(leaf));
    const [pubkey] = PublicKey.findProgramAddressSync([Buffer.from('asset'), tree.toBuffer(), nonce], PROGRAM_ID);
    const id = pubkey.toBase58();
    ids.push(id);
    assets.set(id, { id, grouping: [{ group_key: 'collection', group_value: CREW_COLLECTION }],
      ownership: { owner: owner.toBase58() }, content: { metadata: { name: `Crew #${i}` } },
      compression: { compressed: true, tree: tree.toBase58(), leaf_id: leaf,
        data_hash: owner.toBase58(), creator_hash: owner.toBase58() } });
    proofs.set(id, { root: owner.toBase58(), tree_id: tree.toBase58(),
      proof: Array.from({ length: 20 }, () => Keypair.generate().publicKey.toBase58()) });
  }
  t.mock.method(global, 'fetch', async (_url, init) => {
    const { method, params } = JSON.parse(init.body);
    let result;
    if (method === 'getAssetsByOwner') result = { items: [...assets.values()], limit: 1000 };
    else if (method === 'getAsset') result = assets.get(params.id);
    else if (method === 'getAssetProof') result = proofs.get(params.id);
    else assert.fail(method);
    return { ok: true, json: async () => ({ result }) };
  });
  const [header] = compression.concurrentMerkleTreeHeaderBeet.serialize({
    accountType: compression.CompressionAccountType.ConcurrentMerkleTree,
    header: { __kind: 'V1', fields: [{ maxBufferSize: 2048, maxDepth: 20, authority: tree,
      creationSlot: 11, padding: Array(6).fill(0) }] },
  });
  const events = [];
  const connection = {
    getAccountInfo: async () => ({ owner: compression.SPL_ACCOUNT_COMPRESSION_PROGRAM_ID, data: header,
      space: compression.getConcurrentMerkleTreeAccountSize(20, 2048, 15) }),
    getBalance: async () => 1e9,
    getLatestBlockhash: async () => ({ blockhash: tree.toBase58(), lastValidBlockHeight: 123 }),
    getFeeForMessage: async () => ({ value: 5000 }),
    simulateTransaction: async (tx) => {
      const [budget, ...crew] = tx.message.compiledInstructions;
      assert.ok(tx.message.accountKeys[budget.programIdIndex].equals(ComputeBudgetProgram.programId));
      assert.ok(crew.every(ix => tx.message.accountKeys[ix.programIdIndex].equals(PROGRAM_ID)));
      events.push('simulate ' + crew.length);
      return { value: { err: null } };
    },
    sendRawTransaction: async () => { events.push('broadcast'); return 'offline-signature'; },
    confirmTransaction: async () => {
      events.push('confirm');
      assets.get(ids[2]).ownership.owner = recipient.toBase58();
      return { value: { err: null } };
    },
  };
  const handlers = new Map();
  function stub(path, exports) {
    const id = require.resolve(path);
    const previous = require.cache[id];
    require.cache[id] = { id, filename: id, loaded: true, exports };
    t.after(() => { if (previous) require.cache[id] = previous; else delete require.cache[id]; });
  }
  stub('electron', { app: { getPath: () => '', whenReady: () => new Promise(() => {}), on() {} },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) } });
  stub('../lib/local-store', { loadPublicConfig: async () => ({ rpcUrl: 'https://rpc.invalid',
    wallets: [{ id: 'w', kind: 'ledger', address: owner.toBase58() }] }) });
  stub('../lib/aephia-auth', { readAephiaKey: async () => 'fixture', validateAephiaKey: async () => true });
  stub('../lib/rpc-fallback', { chooseRpcConnection: async () => ({ connection, source: 'configured' }) });
  stub('../lib/ledger-signer', { signTransactionWithLedger: async (tx, addr, path, progress, matched, type) => {
    assert.equal(type, 'crew');
    assert.equal(addr, owner.toBase58());
    events.push('approve');
    tx.sign(payer);
    return { transaction: tx, ledgerPath: path };
  } });
  require('../electron/main.js');
  const event = { sender: { send() {} } };
  const preview = await handlers.get('batch:preview')(event, {
    assetType: 'crew', crewCount: 4, profileId: 'w', recipient: recipient.toBase58(),
  });
  assert.equal(preview.ok, true, preview.message);
  assert.equal(preview.plan.transactionCount, 2);
  assert.deepEqual(events, ['simulate 2', 'simulate 2']);
  const result = await handlers.get('batch:send')(event, { previewId: preview.previewId });
  assert.equal(result.status, 'partial-failure', result.message);
  assert.deepEqual(result.results.map(row => row.status), ['confirmed', 'failed']);
  assert.match(result.results[1].message, /no longer available/);
  assert.deepEqual(events.slice(2), ['simulate 2', 'approve', 'broadcast', 'confirm']);
  const replay = await handlers.get('batch:send')(event, { previewId: preview.previewId });
  assert.equal(replay.ok, false);
});
