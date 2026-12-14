'use strict';

const { chunkInstructionGroups, instructionSize, legacySize, MAX_TRANSACTION_BYTES } = require('./planner');

// Find a minimum partition into singles, pairs and triples within a bounded window.
// A candidate includes every instruction account, including tree, delegate and proof.
// Bubblegum crew transfers each use one instruction with the owner as sole signer.
const SEARCH_WINDOW = 18;

function packWindow(owner, groups) {
  const keys = groups.map(({ instructions: [ix] }) =>
    new Set([owner, ix.programId.toBase58(), ...ix.keys.map(meta => meta.pubkey.toBase58())]));
  const bytes = groups.map(({ instructions: [ix] }) => instructionSize(ix.keys.length, ix.data.length));
  const options = groups.map(() => []);
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      const pairKeys = new Set([...keys[i], ...keys[j]]);
      const pairBytes = bytes[i] + bytes[j];
      if (legacySize(1, pairKeys.size, 2, pairBytes) > MAX_TRANSACTION_BYTES) continue;
      const pair = (1 << i) | (1 << j);
      for (let k = j + 1; k < groups.length; k++) {
        let count = pairKeys.size;
        for (const address of keys[k]) if (!pairKeys.has(address)) count++;
        if (legacySize(1, count, 3, pairBytes + bytes[k]) <= MAX_TRANSACTION_BYTES) {
          options[i].push({ mask: pair | (1 << k), count: 3 });
        }
      }
      options[i].push({ mask: pair, count: 2 });
    }
    options[i].sort((a, b) => b.count - a.count);
    options[i].push({ mask: 1 << i, count: 1 });
  }
  const best = new Map([[0, { chunks: 0 }]]);
  function solve(mask, remaining) {
    if (best.has(mask)) return best.get(mask);
    const first = 31 - Math.clz32(mask & -mask);
    let winner = { chunks: Infinity };
    for (const candidate of options[first]) {
      if ((mask & candidate.mask) !== candidate.mask) continue;
      if (1 + Math.ceil((remaining - candidate.count) / 3) >= winner.chunks) continue;
      const chunks = 1 + solve(mask ^ candidate.mask, remaining - candidate.count).chunks;
      if (chunks < winner.chunks) winner = { chunks, take: candidate.mask };
      if (chunks === Math.ceil(remaining / 3)) break;
    }
    best.set(mask, winner);
    return winner;
  }
  const ordered = [];
  let mask = (1 << groups.length) - 1;
  solve(mask, groups.length);
  while (mask) {
    const { take } = best.get(mask);
    ordered.push(...groups.filter((_, i) => take & (1 << i)));
    mask ^= take;
  }
  return ordered;
}

// Pull matching cards together across window boundaries. Put one unpaired card
// with each matching pair before using surplus pairs as fillers.
function orderByProof(groups) {
  const buckets = new Map();
  for (const group of groups) {
    for (const key of new Set(group.proofAddresses)) {
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(group);
    }
  }
  const paired = new Set();
  const pairs = [];
  for (const bucket of [...buckets.values()].sort((a, b) => a.length - b.length)) {
    let first;
    for (const group of bucket) {
      if (paired.has(group)) continue;
      if (!first) { first = group; continue; }
      pairs.push([first, group]);
      paired.add(first);
      paired.add(group);
      first = undefined;
    }
  }
  const seeds = pairs.slice(0, Math.floor(groups.length / 3));
  const fillers = groups.filter(group => !paired.has(group)).concat(pairs.slice(seeds.length).flat());
  const ordered = seeds.flatMap((pair, i) => [...pair, fillers[i]]);
  return ordered.concat(fillers.slice(seeds.length));
}

function packCrew(owner, groups) {
  const original = chunkInstructionGroups(owner, groups);
  if (original.length < 2) return original;
  const candidates = groups.length > SEARCH_WINDOW ? orderByProof(groups) : groups;
  const ordered = [];
  for (let i = 0; i < candidates.length; i += SEARCH_WINDOW) {
    ordered.push(...packWindow(owner.toBase58(), candidates.slice(i, i + SEARCH_WINDOW)));
  }
  // Serialize the actual instructions again; this can also fit four or more.
  const packed = chunkInstructionGroups(owner, ordered);
  if (packed.length !== original.length) return packed.length < original.length ? packed : original;
  const bundledCards = chunks => chunks.reduce((sum, chunk) => sum + (chunk.length >= 3 ? chunk.length : 0), 0);
  return bundledCards(packed) > bundledCards(original) ? packed : original;
}

module.exports = { packCrew };
