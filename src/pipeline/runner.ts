/** Pipeline runner — orchestrates discover → extract → filter → balance → format → output */

import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { createWriteStream } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { scanRepo } from "../discovery/scanner.js";
import { getHeadSha } from "../discovery/git.js";
import { RepoDatasetError } from "../errors.js";
import { getExtractors } from "../extractors/registry.js";
import { getFormatter } from "../formatters/registry.js";
import { passesQuality } from "./quality.js";
import { Deduplicator } from "./dedup.js";
import { applyBalance, assessTrainability } from "./balance.js";
import type {
  PipelineConfig, PipelineResult, ExtractionContext,
  ExtractedPair, SourceStats, DatasetManifest, RepoInfo,
} from "../types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TOOL_VERSION = await (async () => {
  try {
    const raw = await readFile(resolve(__dirname, "../../package.json"), "utf-8");
    return (JSON.parse(raw) as { version: string }).version;
  } catch { return "1.2.2"; }
})();

const DEFAULT_SEED = 42;

/** Mulberry32 deterministic PRNG for reproducible reservoir sampling */
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Write a progress line to stderr (suppressed when quiet is active) */
function progress(msg: string, quiet: boolean): void {
  if (!quiet) process.stderr.write(msg + "\n");
}

interface CollectedPipelineData {
  repoInfo: RepoInfo;
  headSha: string | null;
  pairsExtracted: number;
  pairsAfterFilter: number;
  finalPairs: ExtractedPair[];
  duplicatesRemoved: number;
  totalTokens: number;
  byExtractor: Record<string, SourceStats>;
  warnings: string[];
  trainability: "good" | "marginal" | "insufficient";
}

/** Single shared discovery → extraction → filtering → dedup → balancing implementation */
async function collectAndBalancePairs(
  config: PipelineConfig,
  quiet: boolean
): Promise<CollectedPipelineData> {
  // 1. Discover
  progress("Scanning repository...", quiet);
  const repoInfo = await scanRepo(config.repoPath, config.include, config.exclude);
  const headSha = await getHeadSha(config.repoPath);
  if (repoInfo.skippedOversized > 0) {
    progress(`Skipped ${repoInfo.skippedOversized} files exceeding 1 MB size limit`, quiet);
  }

  // 2. Setup
  const extractors = getExtractors(config.extractors);
  const dedup = new Deduplicator();
  const rng = createSeededRng(config.seed ?? DEFAULT_SEED);
  const ctx: ExtractionContext = {
    repoPath: config.repoPath,
    repoName: config.repoName,
    repoInfo,
    config,
    headSha,
  };

  // 3. Extract + Filter (collect all pairs with deterministic reservoir sampling)
  let pairsExtracted = 0;
  const maxPairs = config.globalMaxPairs || 100_000;
  const allPairs: ExtractedPair[] = [];
  let totalSeen = 0;
  const extractorWarnings: string[] = [];

  for (const extractor of extractors) {
    progress(`Extracting ${extractor.name}...`, quiet);
    try {
      for await (const pair of extractor.extract(ctx)) {
        pairsExtracted++;
        if (!passesQuality(pair, config)) continue;
        if (dedup.isDuplicate(pair)) continue;

        totalSeen++;
        if (allPairs.length < maxPairs) {
          allPairs.push(pair);
        } else {
          const j = Math.floor(rng() * totalSeen);
          if (j < maxPairs) {
            allPairs[j] = pair;
          }
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const warning = `Warning: ${extractor.name} extractor failed: ${msg} — skipping`;
      process.stderr.write(warning + "\n");
      extractorWarnings.push(warning);
    }
  }

  if (totalSeen > maxPairs) {
    const capWarning = `Dataset capped at ${maxPairs} pairs (${totalSeen} total extracted)`;
    progress(capWarning, quiet);
    extractorWarnings.push(capWarning);
  }

  const dedupStats = dedup.getStats();
  const duplicatesRemoved = dedupStats.exact + dedupStats.near;

  progress(`Extracted ${allPairs.length} pairs across ${extractors.length} extractors`, quiet);

  // 4. Balance (optional)
  let finalPairs: ExtractedPair[];
  let warnings: string[] = [];
  let trainability: "good" | "marginal" | "insufficient";
  let byExtractor: Record<string, SourceStats> = {};

  if (config.balance) {
    const balanceResult = applyBalance(allPairs, config.balance);
    finalPairs = balanceResult.pairs;
    warnings = balanceResult.warnings;
    trainability = balanceResult.trainability;
    byExtractor = balanceResult.after;
  } else {
    finalPairs = allPairs;
    trainability = assessTrainability(allPairs, {}, {});

    const buckets = new Map<string, ExtractedPair[]>();
    for (const p of allPairs) {
      const src = p.metadata.source;
      const existing = buckets.get(src);
      if (existing) existing.push(p);
      else buckets.set(src, [p]);
    }
    const byExtractorEntries: Array<[string, SourceStats]> = [];
    for (const [src, bucket] of buckets) {
      const tokens = bucket.reduce((sum, p) => sum + p.metadata.tokens, 0);
      const avgQuality = bucket.length > 0
        ? bucket.reduce((sum, p) => sum + p.metadata.quality_score, 0) / bucket.length
        : 0;
      byExtractorEntries.push([src, {
        pairs: bucket.length,
        tokens,
        pct: allPairs.length > 0 ? Math.round((bucket.length / allPairs.length) * 100) : 0,
        avgQuality: Math.round(avgQuality * 100) / 100,
      }]);
    }
    byExtractor = Object.fromEntries(byExtractorEntries);

    for (const [src, stats] of Object.entries(byExtractor)) {
      if (stats.pct > 80) {
        warnings.push(`${src} dominance: ${stats.pct}% (recommend --auto-balance)`);
      }
    }
  }

  warnings.push(...extractorWarnings);

  const totalTokens = finalPairs.reduce((sum, p) => sum + p.metadata.tokens, 0);

  return {
    repoInfo,
    headSha,
    pairsExtracted,
    pairsAfterFilter: allPairs.length,
    finalPairs,
    duplicatesRemoved,
    totalTokens,
    byExtractor,
    warnings,
    trainability,
  };
}

export async function runPipeline(config: PipelineConfig): Promise<PipelineResult> {
  const quiet = config.json;
  const collected = await collectAndBalancePairs(config, quiet);
  const {
    repoInfo, headSha, pairsExtracted, pairsAfterFilter,
    finalPairs, duplicatesRemoved, byExtractor, warnings, trainability,
  } = collected;

  const formatter = getFormatter(config.format, config.fimRate, config.fimSpmRate, {
    includeMetadata: config.includeMetadata,
  });

  // 5. Write output and compute dataset SHA-256 digest
  await mkdir(config.outputDir, { recursive: true });
  const outputPath = join(config.outputDir, "dataset.jsonl");
  progress(`Writing ${config.format} output to ${outputPath}...`, quiet);
  const stream = createWriteStream(outputPath, { encoding: "utf-8" });

  let streamError: Error | null = null;
  stream.on("error", (err: NodeJS.ErrnoException) => {
    streamError = err;
  });

  const datasetHasher = createHash("sha256");
  let totalTokens = 0;
  const signalTypeCountsMap = new Map<string, number>();

  for (const pair of finalPairs) {
    const line = formatter.formatPair(pair) + "\n";
    datasetHasher.update(line, "utf-8");
    stream.write(line);
    totalTokens += pair.metadata.tokens;
    const st = pair.metadata.signal_type;
    signalTypeCountsMap.set(st, (signalTypeCountsMap.get(st) ?? 0) + 1);
  }
  const signalTypeCounts: Record<string, number> = Object.fromEntries(signalTypeCountsMap);

  await new Promise<void>((resolveWrite, rejectWrite) => {
    stream.end(() => resolveWrite());
    stream.on("error", rejectWrite);
  });

  if (streamError) {
    const err = streamError as NodeJS.ErrnoException;
    let hint: string;
    switch (err.code) {
      case "ENOSPC":
        hint = "Disk may be full — free space in the output directory";
        break;
      case "EACCES":
        hint = "Permission denied — check write access to the output path";
        break;
      default:
        hint = "Check the output path and try again";
    }
    throw new RepoDatasetError("OUTPUT_WRITE_FAILED", err.message, hint);
  }

  const datasetSha256 = datasetHasher.digest("hex");

  // 6. Write manifest (never leak raw local filesystem config.repoPath)
  const manifestPath = join(config.outputDir, "_manifest.json");
  const manifest: DatasetManifest = {
    schema_version: "2",
    tool_version: TOOL_VERSION,
    created_at: new Date().toISOString(),
    source_repo: { name: config.repoName, commit_sha: headSha },
    dataset_sha256: datasetSha256,
    extractors_used: config.extractors,
    format: config.format,
    balance_config: config.balance,
    filters_applied: { min_tokens: config.minTokens, max_tokens: config.maxTokens, dedup: `exact-sha256+minhash-lsh(t=${0.8})` },
    stats: {
      total_pairs: finalPairs.length,
      total_tokens: totalTokens,
      by_source: Object.fromEntries(Object.entries(byExtractor).map(([k, v]) => [k, v.pairs])),
      by_signal_type: signalTypeCounts,
    },
  };
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));

  return {
    totalFiles: repoInfo.fileCount,
    filesProcessed: repoInfo.sourceFiles.length + repoInfo.docFiles.length + repoInfo.testFiles.length,
    pairsExtracted,
    pairsAfterFilter,
    pairsAfterBalance: finalPairs.length,
    duplicatesRemoved,
    outputPath,
    manifestPath,
    totalTokens,
    byExtractor,
    warnings,
    trainability,
  };
}

/** Dry-run: returns stats without writing */
export async function inspectPipeline(config: PipelineConfig): Promise<PipelineResult> {
  const collected = await collectAndBalancePairs(config, true);

  return {
    totalFiles: collected.repoInfo.fileCount,
    filesProcessed:
      collected.repoInfo.sourceFiles.length +
      collected.repoInfo.docFiles.length +
      collected.repoInfo.testFiles.length,
    pairsExtracted: collected.pairsExtracted,
    pairsAfterFilter: collected.pairsAfterFilter,
    pairsAfterBalance: collected.finalPairs.length,
    duplicatesRemoved: collected.duplicatesRemoved,
    outputPath: "(dry run)",
    manifestPath: null,
    totalTokens: collected.totalTokens,
    byExtractor: collected.byExtractor,
    warnings: collected.warnings,
    trainability: collected.trainability,
  };
}
