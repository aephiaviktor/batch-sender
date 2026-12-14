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
  assert.deepEqual(sizes, [1202, 690]);
  assert.deepEqual(plan.chunks.map(c => c.sizeBytes), sizes);
  assert.equal(plan.networkFeeLamports, 10000);
  assert.equal(plan.transactionCount, 2);
  connection.simulateTransaction = async () => ({ value: { err: 'InvalidProof' } });
  await assert.rejects(planCrew(connection, owner, groups), /simulation failed/);
});

test('actual proof overlap repacks 17 and 18 selected cards without changing their IDs', async () => {
  const { chunkInstructionGroups } = require('../lib/planner');
  const sharedAt = [220, 220, 0, 221, 222, 223, 224, 225, 0, 0, 0, 0, 221, 222, 223, 224, 225, 0];
  const selected = sharedAt.map((shared, i) => {
    const { asset, proof } = fixture(i * 1234, 20 + i * 7, shared);
    return crewGroup(owner, recipient, asset, proof, layout);
  });
  assert.deepEqual(chunkInstructionGroups(owner, selected).map(chunk => chunk.length), [3, 2, 2, 2, 2, 2, 2, 2, 1]);
  const connection = { getLatestBlockhash: async () => ({ blockhash: key(5).toBase58() }),
    getFeeForMessage: async () => ({ value: 5000 }),
    simulateTransaction: async tx => {
      assert.ok(tx.serialize().length <= 1232);
      return { value: { err: null } };
    } };
  for (const count of [17, 18]) {
    const cards = selected.slice(0, count);
    const plan = await planCrew(connection, owner, cards);
    assert.deepEqual(plan.chunkGroups.flat().map(g => g.id).sort(), cards.map(g => g.id).sort());
    assert.equal(plan.transactionCount, 6);
    assert.equal(plan.chunks.filter(c => c.tokens.length === 3).length, count === 17 ? 5 : 6);
    assert.equal(plan.networkFeeLamports, 30000);
  }
});

test('large selections match proof addresses across search windows and disjoint proofs stay in pairs', () => {
  const { packCrew } = require('../lib/crew-packing');
  const makeGroup = (i, shared) => {
    const { asset, proof } = fixture(i * 1000, 20, shared);
    for (let j = 0; j < (shared ? 4 : 5); j++) {
      const bytes = Buffer.alloc(32);
      bytes.writeUInt32LE(1000 + i * 5 + j);
      proof.proof[j] = new PublicKey(bytes).toBase58();
    }
    return crewGroup(owner, recipient, asset, proof, layout);
  };
  const large = Array.from({ length: 36 }, (_, i) => makeGroup(i, i % 3 === 2 ? 0 : 100 + i % 18));
  const result = packCrew(owner, large);
  assert.deepEqual(result.map(chunk => chunk.length), Array(12).fill(3));
  assert.deepEqual(result.flat().map(g => g.id).sort(), large.map(g => g.id).sort());
  const distinct = large.map((_, i) => makeGroup(i, 0));
  assert.deepEqual(packCrew(owner, distinct).map(chunk => chunk.length), Array(18).fill(2));
});

const computeFailure = { err: { InstructionError: [1, 'ProgramFailedToComplete'] },
  logs: ['Program cmt failed: exceeded CUs meter at BPF instruction'] };

function computeTestRpc(simulate) {
  return {
    getLatestBlockhash: async () => ({ blockhash: key(5).toBase58(), lastValidBlockHeight: 123 }),
    getFeeForMessage: async () => ({ value: 5000 }),
    simulateTransaction: async tx => {
      assert.ok(tx.serialize().length <= 1232);
      return { value: simulate(tx.message) };
    },
  };
}

test('fresh signing simulation raises compute and returns the same serialized message that passed', async () => {
  const { ComputeBudgetProgram } = require('@solana/web3.js');
  const { prepareReviewedCrew } = require('../lib/crew');
  const pair = groups.slice(0, 2);
  const ids = pair.map(g => g.id);
  const limits = [];
  let simulated;
  const connection = computeTestRpc(message => {
    const ix = message.compiledInstructions[0];
    assert.ok(message.accountKeys[ix.programIdIndex].equals(ComputeBudgetProgram.programId));
    const limit = Buffer.from(ix.data).readUInt32LE(1);
    limits.push(limit);
    simulated = message.serialize();
    return limit < 1_000_000 ? computeFailure : { err: null };
  });
  const result = await prepareReviewedCrew(connection, owner, ids, async requested => {
    assert.deepEqual(requested, ids);
    return pair;
  });
  assert.deepEqual(limits, [800000, 1400000]);
  assert.deepEqual(result.transaction.serializeMessage(), simulated);
  assert.equal(result.blockhash.lastValidBlockHeight, 123);
});

test('preview splits a compute-exhausted tight triple and quotes the two successful chunks', async () => {
  const triple = groups.slice(0, 3);
  const connection = computeTestRpc(message =>
    message.compiledInstructions.filter(ix => message.accountKeys[ix.programIdIndex].equals(PROGRAM_ID)).length === 3
      ? computeFailure : { err: null });
  const plan = await planCrew(connection, owner, triple);
  assert.deepEqual(plan.chunkGroups, [triple.slice(0, 2), triple.slice(2)]);
  assert.equal(plan.transactionCount, 2);
  assert.equal(plan.instructionCount, 5);
  assert.equal(plan.estimatedTotalLamports, 10000);
});

test('a late CU failure on a tight reviewed triple refreshes the same IDs without splitting', async () => {
  const { prepareReviewedCrew } = require('../lib/crew');
  const triple = groups.slice(0, 3);
  const ids = triple.map(group => group.id);
  let reads = 0;
  const connection = computeTestRpc(() => reads === 1 ? computeFailure : { err: null });
  const { transaction } = await prepareReviewedCrew(connection, owner, ids, async requested => {
    assert.deepEqual(requested, ids);
    reads++;
    return triple;
  });
  assert.equal(reads, 2);
  assert.equal(transaction.instructions.length, 3);
});
