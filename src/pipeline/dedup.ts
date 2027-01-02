/** Deduplication — SHA-256 exact content hash + MinHash near-dedup with LSH */

import { createHash } from "node:crypto";
import type { ExtractedPair } from "../types.js";

// ── MinHash internals (zero deps) ──

const NUM_HASHES = 64;
const NUM_BANDS = 8;
const ROWS_PER_BAND = NUM_HASHES / NUM_BANDS; // 8

/** Large prime for polynomial hashing */
const PRIME = 2_147_483_647; // 2^31 - 1 (Mersenne prime)

/**
 * Polynomial hash with a given seed.
 * Produces a 32-bit unsigned integer from a string.
 */
function polyHash(str: string, seed: number): number {
  let h = seed;
  for (let i = 0; i < str.length; i++) {
    h = (Math.imul(h, 31) + str.charCodeAt(i)) | 0;
  }
  // Force unsigned
  return h >>> 0;
}

/** 64 distinct odd 32-bit multipliers and offsets for universal MinHash permutations */
const HASH_A: Uint32Array = new Uint32Array(NUM_HASHES);
const HASH_B: Uint32Array = new Uint32Array(NUM_HASHES);
(() => {
  let state = 0x9e3779b9;
  const nextU32 = (): number => {
    state = (Math.imul(state ^ (state >>> 15), 0x85ebca6b) + 0xc2b2ae35) >>> 0;
    return state;
  };
  for (let i = 0; i < NUM_HASHES; i++) {
    HASH_A[i] = (nextU32() | 1) >>> 0;
    HASH_B[i] = nextU32();
  }
})();

const BASE_SHINGLE_SEED = 2166136261;

/** Extract whitespace-split character 3-grams (shingles) from text */
function shingleize(text: string): Set<string> {
  const tokens = text.split(/\s+/).filter(t => t.length > 0);
  const shingles = new Set<string>();
  for (let i = 0; i <= tokens.length - 3; i++) {
    shingles.add(tokens[i] + " " + tokens[i + 1] + " " + tokens[i + 2]);
  }
  // Fallback: if text is too short for 3-grams, use individual tokens
  if (shingles.size === 0) {
    for (const t of tokens) shingles.add(t);
  }
  return shingles;
}

/** Compute MinHash signature (hash each shingle once, then apply 64 universal permutations) */
function computeSignature(shingles: Set<string>): Uint32Array {
  const sig = new Uint32Array(NUM_HASHES);
  sig.fill(0xFFFFFFFF); // initialize to max

  for (const shingle of shingles) {
    const base = polyHash(shingle, BASE_SHINGLE_SEED);
    for (let i = 0; i < NUM_HASHES; i++) {
      const h = (Math.imul(HASH_A[i], base) + HASH_B[i]) >>> 0;
      if (h < sig[i]) sig[i] = h;
    }
  }
  return sig;
}

/** Estimate Jaccard similarity from two MinHash signatures */
function signatureSimilarity(a: Uint32Array, b: Uint32Array): number {
  let matches = 0;
  for (let i = 0; i < NUM_HASHES; i++) {
    if (a[i] === b[i]) matches++;
  }
  return matches / NUM_HASHES;
}

/** Compute all band bucket keys once per signature */
function computeBandKeys(sig: Uint32Array): string[] {
  const keys = new Array<string>(NUM_BANDS);
  for (let b = 0; b < NUM_BANDS; b++) {
    const start = b * ROWS_PER_BAND;
    let key = "";
    for (let i = start; i < start + ROWS_PER_BAND; i++) {
      key += sig[i].toString(36) + "|";
    }
    keys[b] = key;
  }
  return keys;
}

// ── Public API ──

export class Deduplicator {
  private seen = new Set<string>();
  private threshold: number;

  // MinHash state
  private signatures: Uint32Array[] = [];
  private lshBuckets: Map<string, number[]>[] = [];

  private exactCount = 0;
  private nearCount = 0;

  constructor(threshold = 0.8) {
    this.threshold = threshold;
    // Initialize one bucket map per band
    for (let b = 0; b < NUM_BANDS; b++) {
      this.lshBuckets.push(new Map());
    }
  }

  /**
   * Check if a pair is a duplicate (exact or near-duplicate).
   * Returns true if duplicate, false if unique.
   */
  isDuplicate(pair: ExtractedPair): boolean {
    // --- Pass 1: exact SHA-256 dedup ---
    const key = pair.metadata.id || createHash("sha256")
      .update(`${pair.instruction}\x00${pair.input}\x00${pair.output}`)
      .digest("hex");

    if (this.seen.has(key)) {
      this.exactCount++;
      return true;
    }
    this.seen.add(key);

    // --- Pass 2: MinHash near-dedup ---
    const content = `${pair.instruction} ${pair.input} ${pair.output}`;
    const shingles = shingleize(content);

    // Very short content can't meaningfully be near-deduped
    if (shingles.size < 3) {
      const shortSig = computeSignature(shingles);
      this.indexSignature(shortSig, computeBandKeys(shortSig));
      return false;
    }

    const sig = computeSignature(shingles);
    const bandKeys = computeBandKeys(sig);

    // LSH: check candidate pairs from band buckets (reuse precomputed band keys)
    const candidateIndices = new Set<number>();
    for (let b = 0; b < NUM_BANDS; b++) {
      const bucket = this.lshBuckets[b].get(bandKeys[b]);
      if (bucket) {
        for (const idx of bucket) candidateIndices.add(idx);
      }
    }

    // Check candidates against threshold
    for (const idx of candidateIndices) {
      const sim = signatureSimilarity(sig, this.signatures[idx]);
      if (sim >= this.threshold) {
        this.nearCount++;
        return true;
      }
    }

    // Not a duplicate — index this signature using the already-computed band keys
    this.indexSignature(sig, bandKeys);
    return false;
  }

  /** Add a signature to the LSH index */
  private indexSignature(sig: Uint32Array, bandKeys: string[]): void {
    const idx = this.signatures.length;
    this.signatures.push(sig);
    for (let b = 0; b < NUM_BANDS; b++) {
      const bk = bandKeys[b];
      const bucket = this.lshBuckets[b].get(bk);
      if (bucket) {
        bucket.push(idx);
      } else {
        this.lshBuckets[b].set(bk, [idx]);
      }
    }
  }

  get count(): number {
    return this.seen.size;
  }

  getStats(): { exact: number; near: number } {
    return { exact: this.exactCount, near: this.nearCount };
  }
}
