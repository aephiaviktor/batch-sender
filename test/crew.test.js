'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PublicKey } = require('@solana/web3.js');
const { PROGRAM_ID } = require('@metaplex-foundation/mpl-bubblegum');
const { CREW_COLLECTION, crewGroup, listCrew, selectCrew, planCrew } = require('../lib/crew');

const key = (n) => new PublicKey(Buffer.alloc(32, n));
const owner = key(1);
const recipient = key(2);
const tree = key(3);
const layout = { depth: 20, canopy: 15 };
function fixture(leaf, seed, shared = 0) {
  const nonce = Buffer.alloc(8);
  nonce.writeBigUInt64LE(BigInt(leaf));
  const [id] = PublicKey.findProgramAddressSync([Buffer.from('asset'), tree.toBuffer(), nonce], PROGRAM_ID);
  const asset = {
    id: id.toBase58(), content: { metadata: { name: `Crew #${leaf}` } },
    ownership: { owner: owner.toBase58() }, grouping: [{ group_key: 'collection', group_value: CREW_COLLECTION }],
    compression: { compressed: true, tree: tree.toBase58(), leaf_id: leaf,
      data_hash: key(7).toBase58(), creator_hash: key(8).toBase58() },
  };
  const nodes = Array.from({ length: 20 }, (_, i) => key(i === 4 && shared ? shared : seed + i).toBase58());
  const proof = { root: key(6).toBase58(), tree_id: tree.toBase58(), proof: nodes };
  return { asset, proof };
}
const cards = [fixture(74135, 20, 90), fixture(74141, 40, 90), fixture(46233, 60), fixture(99001, 100)];
const groups = cards.map(({ asset, proof }) => crewGroup(owner, recipient, asset, proof, layout));

test('count favors nearby leaves, explicit selection is exact and duplicate or missing cards are rejected', () => {
  const inventory = cards.map(c => c.asset).reverse();
  assert.deepEqual(selectCrew(inventory, { crewCount: 2 }).map(x => x.id), cards.slice(0, 2).map(c => c.asset.id));
  const ids = [inventory[0].id, inventory[1].id];
  assert.deepEqual(new Set(selectCrew(inventory, { crewIds: ids }).map(x => x.id)), new Set(ids));
  for (const request of [{ crewCount: 0 }, { crewCount: 5 }, { crewCount: 1.5 }, { crewIds: [ids[0], ids[0]] }, { crewIds: ['missing'] }])
    assert.throws(() => selectCrew(inventory, request));
});

test('inventory paginates, deduplicates and excludes other owners, collections, frozen and burned cards', async () => {
  const valid = cards[0].asset;
  const pages = [[valid, { ...valid, id: 'foreign', ownership: { owner: recipient.toBase58() } }],
    [valid, { ...valid, id: 'fake', grouping: [{ ...valid.grouping[0], verified: false }] }],
    [{ ...valid, id: 'burned', burnt: true }, { ...valid, id: 'frozen', ownership: { ...valid.ownership, frozen: true } }],
    [cards[1].asset]];
  const result = await listCrew('', owner.toBase58(), async (_, method, params) => {
    assert.equal(method, 'getAssetsByOwner');
    return { limit: 2, items: pages[params.page - 1] };
  });
  assert.deepEqual(result.map(c => c.id), cards.slice(0, 2).map(c => c.asset.id));
});

test('crew transfer binds asset ID, tree, owner, delegate and destination; trims embedded canopy', () => {
  const { asset, proof } = cards[0];
  const ix = groups[0].instructions[0];
  assert.equal(ix.keys.length, 13);
  assert.equal(ix.keys[1].isSigner, true);
  assert.ok(ix.keys[1].pubkey.equals(owner));
  assert.ok(ix.keys[3].pubkey.equals(recipient));
  assert.deepEqual(ix.keys.slice(8).map(k => k.pubkey.toBase58()), proof.proof.slice(0, 5));
  assert.throws(() => crewGroup(recipient, owner, asset, proof, layout));
  assert.throws(() => crewGroup(owner, recipient, { ...asset, id: recipient.toBase58() }, proof, layout));
  assert.throws(() => crewGroup(owner, recipient, asset, { ...proof, tree_id: '' }, layout));
  assert.throws(() => crewGroup(owner, recipient, asset, { ...proof, proof: [] }, layout));
  const delegated = { ...asset, ownership: { ...asset.ownership, delegate: key(91).toBase58() } };
  assert.ok(crewGroup(owner, recipient, delegated, proof, layout).instructions[0].keys[2].pubkey.equals(key(91)));
});

test('three nearby crew use one 1,202-byte packet; a fourth gets another simulated transaction', async () => {
  const sizes = [];
  const connection = { getLatestBlockhash: async () => ({ blockhash: key(5).toBase58() }),
    getFeeForMessage: async () => ({ value: 5000 }),
    simulateTransaction: async (tx, options) => {
      assert.equal(options.sigVerify, false);
      assert.equal(tx.message.header.numRequiredSignatures, 1);
      sizes.push(tx.serialize().length);
      return { value: { err: null } };
    } };
  const plan = await planCrew(connection, owner, groups);
  assert.deepEqual(sizes, [1202, 650]);
  assert.deepEqual(plan.chunks.map(c => c.sizeBytes), sizes);
  assert.equal(plan.networkFeeLamports, 10000);
  assert.equal(plan.transactionCount, 2);
  connection.simulateTransaction = async () => ({ value: { err: 'InvalidProof' } });
  await assert.rejects(planCrew(connection, owner, groups), /simulation failed/);
});
