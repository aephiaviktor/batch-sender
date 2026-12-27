'use strict';

const { ComputeBudgetProgram, PublicKey, Transaction, VersionedTransaction } = require('@solana/web3.js');
const { createTransferInstruction, PROGRAM_ID: BUBBLEGUM } = require('@metaplex-foundation/mpl-bubblegum');
const {
  concurrentMerkleTreeHeaderBeet, concurrentMerkleTreeHeaderDataV1Beet, CompressionAccountType,
  getCanopyDepth, getConcurrentMerkleTreeAccountSize, SPL_ACCOUNT_COMPRESSION_PROGRAM_ID, SPL_NOOP_PROGRAM_ID,
} = require('@solana/spl-account-compression');
const { packCrew } = require('./crew-packing');
const { serializedTransactionSize, MAX_TRANSACTION_BYTES } = require('./planner');

const CREW_COLLECTION = 'CREWSAACJTKHKhZi96pLRJXsxiGbdZaQHdFW9r7qGJkB';

async function das(url, method, params) {
  let response;
  try {
    const request = typeof url === 'function' ? url : fetch;
    response = await request(typeof url === 'function' ? undefined : url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw new Error('Crew lookup could not reach the configured RPC. Check the URL in Wallet settings.');
  }
  if (!response.ok) throw new Error(`Crew RPC returned HTTP ${response.status} for ${method}.`);
  const data = await response.json();
  if (data.error || !data.result) throw new Error(`Crew lookup failed (${method}). Use a mainnet RPC with Digital Asset Standard (DAS) support in Wallet settings.`);
  return data.result;
}

function isOwnedCrew(asset, owner) {
  return asset?.compression?.compressed === true && !asset.burnt && !asset.ownership?.frozen
    && asset.ownership?.owner === owner && asset.grouping?.some(group =>
      group.group_key === 'collection' && group.group_value === CREW_COLLECTION && group.verified !== false);
}

function cardName(asset) {
  return asset.content?.metadata?.name || `Crew ${asset.id}`;
}

async function listCrew(url, owner, call = das) {
  const cards = new Map();
  const seen = new Set();
  const limit = 1000;
  for (let page = 1; ; page++) {
    const result = await call(url, 'getAssetsByOwner', { ownerAddress: owner, page, limit });
    if (!Array.isArray(result.items)) throw new Error('The configured RPC returned an invalid crew inventory.');
    const before = seen.size;
    for (const asset of result.items) {
      seen.add(asset.id);
      if (isOwnedCrew(asset, owner)) cards.set(asset.id, asset);
    }
    if (!result.items.length || result.items.length < (result.limit || limit)) break;
    if (seen.size === before) throw new Error('Crew inventory pagination stalled. Refresh and try again.');
  }
  return [...cards.values()];
}

// Nearby leaves on the same tree share proof nodes. Prefer dense 16-leaf neighborhoods
// (including when only some of the inventory is needed), then keep each tree together.
function orderCrew(assets) {
  const trees = new Map();
  for (const asset of assets) {
    const { tree, leaf_id: leaf } = asset.compression;
    if (!trees.has(tree)) trees.set(tree, new Map());
    const buckets = trees.get(tree);
    const bucket = Math.floor(leaf / 16);
    if (!buckets.has(bucket)) buckets.set(bucket, []);
    buckets.get(bucket).push(asset);
  }
  const sortedTrees = [...trees].map(([tree, buckets]) => {
    const clusters = [...buckets.values()].map(cluster => cluster.sort((a, b) => a.compression.leaf_id - b.compression.leaf_id))
      .sort((a, b) => b.length - a.length || a[0].compression.leaf_id - b[0].compression.leaf_id);
    return { tree, peak: clusters[0].length, cards: clusters.flat() };
  });
  return sortedTrees.sort((a, b) => b.peak - a.peak || b.cards.length - a.cards.length || a.tree.localeCompare(b.tree))
    .flatMap(tree => tree.cards);
}

function selectCrew(inventory, request) {
  if (request.crewIds !== undefined) {
    if (!Array.isArray(request.crewIds) || !request.crewIds.length || new Set(request.crewIds).size !== request.crewIds.length)
      throw new Error('Select distinct crew cards to send.');
    const byId = new Map(inventory.map(asset => [asset.id, asset]));
    return orderCrew(request.crewIds.map(id => {
      if (!byId.has(id)) throw new Error('A selected crew card is no longer available. Refresh the crew list.');
      return byId.get(id);
    }));
  }
  if (!Number.isSafeInteger(request.crewCount) || request.crewCount < 1 || request.crewCount > inventory.length)
    throw new Error('Enter a whole crew count within the available inventory.');
  return orderCrew(inventory).slice(0, request.crewCount);
}

function crewGroup(owner, recipient, asset, proof, treeInfo) {
  if (!isOwnedCrew(asset, owner.toBase58())) throw new Error('The sender no longer owns this transferable Star Atlas crew card.');
  const c = asset.compression;
  const leaf = c.leaf_id;
  if (!Number.isSafeInteger(leaf) || leaf < 0 || leaf >= 2 ** treeInfo.depth) throw new Error('Invalid crew leaf index.');
  const tree = new PublicKey(c.tree);
  const nonce = Buffer.alloc(8);
  nonce.writeBigUInt64LE(BigInt(leaf));
  const [id] = PublicKey.findProgramAddressSync([Buffer.from('asset'), tree.toBuffer(), nonce], BUBBLEGUM);
  const needed = treeInfo.depth - treeInfo.canopy;
  if (id.toBase58() !== asset.id || proof.tree_id !== c.tree || !Array.isArray(proof.proof)
    || proof.proof.length < needed || proof.proof.length > treeInfo.depth)
    throw new Error(`Inconsistent Merkle proof for ${cardName(asset)}. Refresh and try again.`);
  const proofAddresses = proof.proof.slice(0, needed);
  const instruction = createTransferInstruction({
    treeAuthority: PublicKey.findProgramAddressSync([tree.toBuffer()], BUBBLEGUM)[0],
    leafOwner: owner, leafDelegate: new PublicKey(asset.ownership.delegate || owner), newLeafOwner: recipient,
    merkleTree: tree, logWrapper: SPL_NOOP_PROGRAM_ID, compressionProgram: SPL_ACCOUNT_COMPRESSION_PROGRAM_ID,
    anchorRemainingAccounts: proofAddresses.map(key => ({ pubkey: new PublicKey(key), isWritable: false, isSigner: false })),
  }, {
    root: new PublicKey(proof.root).toBytes(), dataHash: new PublicKey(c.data_hash).toBytes(),
    creatorHash: new PublicKey(c.creator_hash).toBytes(), nonce: leaf, index: leaf,
  });
  instruction.keys[1].isSigner = true; // Bubblegum accepts the owner or the delegate. Batch Sender uses the owner.
  return { id: asset.id, name: cardName(asset), proofAddresses, instructions: [instruction] };
}

function crewReader(connection, url, owner, recipient) {
  const layouts = new Map();
  async function treeLayout(tree) {
    const key = new PublicKey(tree);
    const length = 2 + concurrentMerkleTreeHeaderDataV1Beet.byteSize;
    let info = await connection.getAccountInfo(key, { commitment: 'confirmed', dataSlice: { offset: 0, length } });
    // Some RPCs omit total account space on sliced reads. Read the full buffer only on those RPCs.
    if (info && !Number.isSafeInteger(info.space)) info = await connection.getAccountInfo(key, 'confirmed');
    if (!info?.owner.equals(SPL_ACCOUNT_COMPRESSION_PROGRAM_ID)) throw new Error('Invalid crew compression tree.');
    const [header] = concurrentMerkleTreeHeaderBeet.deserialize(info.data);
    if (header.accountType !== CompressionAccountType.ConcurrentMerkleTree || header.header.__kind !== 'V1')
      throw new Error('Unsupported crew compression tree.');
    const { maxDepth: depth, maxBufferSize } = header.header.fields[0];
    const treeBytes = getConcurrentMerkleTreeAccountSize(depth, maxBufferSize, 0);
    const canopy = getCanopyDepth((info.space ?? info.data.length) - treeBytes);
    if (!Number.isInteger(canopy) || canopy < 0 || canopy > depth) throw new Error('Invalid crew tree canopy.');
    return { depth, canopy };
  }
  return async function readGroups(cards) {
    const result = [];
    for (let i = 0; i < cards.length; i += 4) {
      const groups = await Promise.all(cards.slice(i, i + 4).map(async card => {
        const asset = typeof card === 'string' ? await das(url, 'getAsset', { id: card }) : card;
        if (typeof card === 'string' && asset.id !== card) throw new Error('The RPC returned a different crew card.');
        if (!isOwnedCrew(asset, owner.toBase58())) throw new Error('A reviewed crew card is no longer available.');
        const tree = asset.compression.tree;
        if (!layouts.has(tree)) layouts.set(tree, treeLayout(tree));
        const [layout, proof] = await Promise.all([layouts.get(tree), das(url, 'getAssetProof', { id: asset.id })]);
        return crewGroup(owner, recipient, asset, proof, layout);
      }));
      result.push(...groups);
    }
    return result;
  };
}

const MAX_CREW_COMPUTE_UNITS = 1_400_000;

class CrewComputeError extends Error {}

async function simulateCrew(connection, transaction) {
  const sizeBytes = serializedTransactionSize(transaction);
  if (sizeBytes > MAX_TRANSACTION_BYTES) throw new Error('Refreshed crew proofs exceed the reviewed transaction size limit. Preview again.');
  const response = await connection.simulateTransaction(new VersionedTransaction(transaction.compileMessage()), {
    sigVerify: false, commitment: 'confirmed',
  });
  const { err, logs = [] } = response.value;
  if (err) {
    const evidence = [JSON.stringify(err), ...(logs || [])];
    if (evidence.some(line => /ComputationalBudgetExceeded|exceeded CUs meter|compute units exceeded/i.test(line))) {
      throw new CrewComputeError('This crew transaction exceeded its compute budget during simulation.');
    }
    const detail = logs?.filter(line => /Error|failed/i.test(line)).slice(0, 2).join(' · ');
    throw new Error(`Crew simulation failed: ${detail || JSON.stringify(err)}. Refresh and preview again.`);
  }
  return sizeBytes;
}

async function prepareCrewTransaction(connection, owner, blockhash, groups) {
  const tx = new Transaction({ feePayer: owner, recentBlockhash: blockhash });
  const limit = Math.min(400_000 * groups.length, MAX_CREW_COMPUTE_UNITS);
  const budget = units => ComputeBudgetProgram.setComputeUnitLimit({ units });
  tx.add(budget(limit));
  for (const group of groups) tx.add(...group.instructions);
  // A triple with shared proof accounts can fit only without the budget instruction.
  const hasBudget = serializedTransactionSize(tx) <= MAX_TRANSACTION_BYTES;
  if (!hasBudget) tx.instructions.shift();
  try {
    return { transaction: tx, sizeBytes: await simulateCrew(connection, tx) };
  } catch (error) {
    if (!(error instanceof CrewComputeError) || !hasBudget || limit === MAX_CREW_COMPUTE_UNITS) throw error;
    tx.instructions[0] = budget(MAX_CREW_COMPUTE_UNITS);
    return { transaction: tx, sizeBytes: await simulateCrew(connection, tx) };
  }
}

async function prepareReviewedCrew(connection, owner, ids, readCrew) {
  // A preceding transfer updates the tree. Give the proof indexer one more read
  // if reconciliation of an older proof exhausts compute on the reviewed packet.
  for (let attempt = 0; ; attempt++) {
    const groups = await readCrew(ids);
    const blockhash = await connection.getLatestBlockhash('confirmed');
    try {
      const { transaction } = await prepareCrewTransaction(connection, owner, blockhash.blockhash, groups);
      return { transaction, blockhash };
    } catch (error) {
      if (!(error instanceof CrewComputeError)) throw error;
      if (attempt > 0) throw new Error('Fresh crew proofs still exceed the compute budget. Preview the unsent cards again.', { cause: error });
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
}

async function planCrew(connection, owner, groups) {
  const chunkGroups = [];
  const chunks = [];
  let networkFeeLamports = 0;
  let instructionCount = 0;
  async function previewChunk(chunk) {
    const { blockhash } = await connection.getLatestBlockhash('confirmed');
    let prepared;
    try {
      prepared = await prepareCrewTransaction(connection, owner, blockhash, chunk);
    } catch (error) {
      if (!(error instanceof CrewComputeError) || chunk.length === 1) throw error;
      const middle = Math.ceil(chunk.length / 2);
      await previewChunk(chunk.slice(0, middle));
      await previewChunk(chunk.slice(middle));
      return;
    }
    const { transaction, sizeBytes } = prepared;
    const { value: feeLamports } = await connection.getFeeForMessage(transaction.compileMessage(), 'confirmed');
    if (feeLamports == null) throw new Error('The crew transaction fee is unavailable. Preview again.');
    networkFeeLamports += feeLamports;
    instructionCount += transaction.instructions.length;
    chunkGroups.push(chunk);
    chunks.push({ index: chunks.length + 1, sizeBytes, feeLamports, tokens: chunk.map(group => group.name) });
  }
  for (const chunk of packCrew(owner, groups)) await previewChunk(chunk);
  return { chunkGroups, chunks, transactionCount: chunks.length, instructionCount,
    networkFeeLamports, ataCreations: [], ataRentLamports: 0, estimatedTotalLamports: networkFeeLamports, isAtomic: chunks.length === 1 };
}

module.exports = { CREW_COLLECTION, cardName, listCrew, selectCrew, crewGroup, crewReader, prepareReviewedCrew, planCrew };
