/** Distribution validation — length stats, entropy, source balance */

import { estimateTokens } from "../pipeline/tokens.js";

export interface DistributionResult {
  pass: boolean;
  tokenStats: { mean: number; median: number; stddev: number; cv: number; p10: number; p25: number; p50: number; p75: number; p90: number };
  sourceBalance: Record<string, number>;
  sourceEntropy: number;
  sourceEntropyMax: number;
  signalTypes: Record<string, number>;
  signalEntropy: number;
  signalEntropyMax: number;
  dominantSource: string | null;
}

export function validateDistribution(pairs: ParsedPair[]): DistributionResult {
  if (pairs.length === 0) {
    return {
      pass: false,
      tokenStats: { mean: 0, median: 0, stddev: 0, cv: 0, p10: 0, p25: 0, p50: 0, p75: 0, p90: 0 },
      sourceBalance: {},
      sourceEntropy: 0,
      sourceEntropyMax: 0,
      signalTypes: {},
      signalEntropy: 0,
      signalEntropyMax: 0,
      dominantSource: null,
    };
  }

  // Token lengths (sanitize non-finite / negative token counts)
  const lengths = pairs.map((p) => (Number.isFinite(p.tokens) && p.tokens >= 0 ? p.tokens : 0));
  lengths.sort((a, b) => a - b);

  const mean = lengths.reduce((a, b) => a + b, 0) / lengths.length;
  const median = lengths[Math.floor(lengths.length / 2)];
  const variance = lengths.reduce((sum, l) => sum + (l - mean) ** 2, 0) / lengths.length;
  const stddev = Math.sqrt(variance);
  const cv = mean > 0 ? stddev / mean : 0;

  const p10 = percentile(lengths, 10);
  const p25 = percentile(lengths, 25);
  const p50 = percentile(lengths, 50);
  const p75 = percentile(lengths, 75);
  const p90 = percentile(lengths, 90);

  // Source balance (Map avoids Object.prototype collisions)
  const sourceCounts = new Map<string, number>();
  for (const p of pairs) {
    sourceCounts.set(p.source, (sourceCounts.get(p.source) ?? 0) + 1);
  }
  const sourceBalance: Record<string, number> = Object.fromEntries(
    [...sourceCounts.entries()].map(([src, count]) => [src, Math.round((count / pairs.length) * 100) / 100]),
  );

  // Source entropy
  const sourceProbs = [...sourceCounts.values()].map((c) => c / pairs.length);
  const sourceEntropy = shannonEntropy(sourceProbs);
  const sourceEntropyMax = sourceCounts.size > 1 ? Math.log2(sourceCounts.size) : 1;

  // Signal types
  const signalCounts = new Map<string, number>();
  for (const p of pairs) {
    if (p.signalType) signalCounts.set(p.signalType, (signalCounts.get(p.signalType) ?? 0) + 1);
  }
  const signalTypes: Record<string, number> = Object.fromEntries(signalCounts.entries());
  const signalProbs = [...signalCounts.values()].map((c) => c / pairs.length);
  const signalEntropy = shannonEntropy(signalProbs);
  const signalEntropyMax = signalCounts.size > 1 ? Math.log2(signalCounts.size) : 1;

  // Dominant source
  let dominantSource: string | null = null;
  for (const [src, pct] of Object.entries(sourceBalance)) {
    if (pct > 0.6) dominantSource = src;
  }

  // Pass conditions
  const pass = cv >= 0.3 && cv <= 2.0 && p10 > 20 && p90 < 2000 && !dominantSource;

  return {
    pass,
    tokenStats: { mean: Math.round(mean), median, stddev: Math.round(stddev), cv: Math.round(cv * 100) / 100, p10, p25, p50, p75, p90 },
    sourceBalance,
    sourceEntropy: Math.round(sourceEntropy * 100) / 100,
    sourceEntropyMax: Math.round(sourceEntropyMax * 100) / 100,
    signalTypes,
    signalEntropy: Math.round(signalEntropy * 100) / 100,
    signalEntropyMax: Math.round(signalEntropyMax * 100) / 100,
    dominantSource,
  };
}

export interface ParsedPair {
  tokens: number;
  source: string;
  signalType: string | null;
  text: string;
  instruction: string;
  /** Full concatenated text across all fields (used by contamination scanner) */
  fullText?: string;
}

function percentile(sorted: number[], p: number): number {
  const idx = Math.floor((p / 100) * sorted.length);
  return sorted[Math.min(idx, sorted.length - 1)];
}

function shannonEntropy(probs: number[]): number {
  let h = 0;
  for (const p of probs) {
    if (p > 0) h -= p * Math.log2(p);
  }
  return h;
}
