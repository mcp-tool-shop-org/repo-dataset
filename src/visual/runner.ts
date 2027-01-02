/** Visual pipeline runner — scan → extract → validate → format → output */

import { readFileSync, createWriteStream } from "node:fs";
import { mkdir, writeFile, copyFile } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { getHeadSha } from "../discovery/git.js";
import { scanVisualRepo } from "./scanner.js";
import { filterRepoInfoBySplit, isEvalSplit } from "./splits.js";
import { extractAssetRecords, extractComparisons, generateSyntheticPairs, extractConstitutionLinked, extractSetCoherence } from "./extractors.js";
import { getVisualFormatter } from "./formatters.js";
import type { SplitIsolationSummary, VisualPipelineConfig, VisualPipelineResult, VisualRepoInfo } from "../types.js";
import type { VisualTrainingUnit } from "./extractors.js";

/** Extended config with optional fields not yet in types.ts */
interface VisualPipelineConfigExt extends VisualPipelineConfig {
  minQuality?: number;
  maxPerTask?: number;
  minResolution?: number;
  maxResolution?: number;
  seed?: number;
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const TOOL_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(resolve(__dirname, "..", ".."), "package.json"), "utf8")) as { version?: string };
    return typeof pkg.version === "string" && pkg.version ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

interface CollectedVisualUnits {
  repoInfo: VisualRepoInfo;
  splitIsolation: SplitIsolationSummary;
  allUnits: VisualTrainingUnit[];
  balancedUnits: VisualTrainingUnit[];
  droppedIncomplete: number;
  invalidImages: number;
  dedupCount: number;
  qualityFilteredCount: number;
  resolutionFilteredCount: number;
  balancedDroppedCount: number;
  minQuality: number;
  minRes: number;
  maxRes: number;
  maxPerTask: number;
  seed: number;
  triangleCompletionRate: number;
  taskCounts: Record<string, string>;
}

/** Deterministic PRNG (Mulberry32) for reproducible task balancing. */
function createSeededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Write progress to stderr when output is not piped and --json is not active. */
function progress(config: VisualPipelineConfig, msg: string): void {
  if (config.json) return;
  if (!process.stderr.isTTY) return;
  process.stderr.write(msg + "\n");
}

async function collectAndFilterVisualUnits(
  config: VisualPipelineConfigExt,
  options: { embed: boolean; emitLogs: boolean },
): Promise<CollectedVisualUnits> {
  // 1. Scan (with image validation + optional embedding)
  if (options.emitLogs) progress(config, "Scanning visual repository...");
  const scannedRepoInfo = await scanVisualRepo(config.repoPath, {
    embed: options.embed,
    validateImages: true,
  });

  // 1b. Enforce strict split/partition/holdout isolation before any extraction or synthetic pairing
  const { filtered: repoInfo, isolation: splitIsolation } = filterRepoInfoBySplit(scannedRepoInfo, {
    split: config.split,
    excludeSplits: config.excludeSplits,
  });

  if (options.emitLogs) {
    progress(
      config,
      `Found ${repoInfo.assets.length} assets, ${repoInfo.assets.filter((a) => a.record_path).length} records, ${repoInfo.comparisons.length} comparisons`,
    );
  }

  // 2. Build system prompt from repo name
  const systemPrompt = `You are a visual style judge for the ${config.repoName} project.`;

  // 3. Collect all training units
  if (options.emitLogs) progress(config, "Extracting visual training data...");
  const allUnits: VisualTrainingUnit[] = [];

  if (config.extractors.includes("asset_record")) {
    for (const unit of extractAssetRecords(repoInfo, systemPrompt)) {
      allUnits.push(unit);
    }
  }

  if (config.extractors.includes("comparison")) {
    for (const unit of extractComparisons(repoInfo, systemPrompt)) {
      allUnits.push(unit);
    }
  }

  // Synthetic pairs (from approved/rejected when no explicit comparisons; never for eval/holdout splits)
  if (config.generateSyntheticPairs && !isEvalSplit(splitIsolation.activeSplit)) {
    for (const { comparison, units } of generateSyntheticPairs(repoInfo, systemPrompt)) {
      repoInfo.comparisons.push(comparison);
      allUnits.push(...units);
    }
    repoInfo.yield.syntheticComparisons = repoInfo.comparisons.filter((c) => c.source === "synthetic_status_pair").length;
  }

  if (config.extractors.includes("constitution")) {
    for await (const unit of extractConstitutionLinked(repoInfo, systemPrompt)) {
      allUnits.push(unit);
    }
  }

  if (config.extractors.includes("set_coherence")) {
    for (const unit of extractSetCoherence(repoInfo, systemPrompt)) {
      allUnits.push(unit);
    }
  }

  // 4. Triangle enforcement — drop incomplete units unless --allow-incomplete
  let droppedIncomplete = 0;
  let invalidImages = 0;
  let triangleComplete = 0;
  const triangleFiltered: VisualTrainingUnit[] = [];

  for (const unit of allUnits) {
    if (!unit.imageRefs.every((r) => r.valid)) invalidImages++;
    if (unit.binding.triangle_complete) triangleComplete++;

    if (!config.allowIncomplete && !unit.binding.triangle_complete) {
      droppedIncomplete++;
      continue;
    }
    triangleFiltered.push(unit);
  }

  const triangleCompletionRate = allUnits.length > 0
    ? Math.round((triangleComplete / allUnits.length) * 100) / 100
    : 0;

  // 4b. Dedup — exact dedup using SHA-256 of primary image ref + text content
  let dedupCount = 0;
  const dedupFiltered: VisualTrainingUnit[] = [];
  const seenHashes = new Set<string>();

  for (const unit of triangleFiltered) {
    const hash = computeUnitHash(unit);
    if (seenHashes.has(hash)) {
      dedupCount++;
      continue;
    }
    seenHashes.add(hash);
    dedupFiltered.push(unit);
  }

  if (options.emitLogs && dedupCount > 0) {
    progress(config, `Deduped ${dedupCount} duplicate units`);
  }

  // 4c. Quality threshold — drop units below minQuality
  const minQuality = config.minQuality ?? 0.0;
  let qualityFilteredCount = 0;
  const qualityFiltered: VisualTrainingUnit[] = [];

  for (const unit of dedupFiltered) {
    if (minQuality > 0 && unit.metadata.quality_score < minQuality) {
      qualityFilteredCount++;
      continue;
    }
    qualityFiltered.push(unit);
  }

  if (options.emitLogs && qualityFilteredCount > 0) {
    progress(config, `Filtered ${qualityFilteredCount} units below quality threshold ${minQuality}`);
  }

  // 4d. Resolution filtering — drop units with images outside resolution range
  const minRes = config.minResolution ?? 32;
  const maxRes = config.maxResolution ?? 4096;
  let resolutionFilteredCount = 0;
  const resFiltered: VisualTrainingUnit[] = [];

  for (const unit of qualityFiltered) {
    const outsideRange = unit.imageRefs.some(
      (r) => r.valid && (r.width < minRes || r.height < minRes || r.width > maxRes || r.height > maxRes),
    );
    if (outsideRange) {
      resolutionFilteredCount++;
      continue;
    }
    resFiltered.push(unit);
  }

  if (options.emitLogs && resolutionFilteredCount > 0) {
    process.stderr.write(`Filtered ${resolutionFilteredCount} images outside resolution range [${minRes}-${maxRes}px]\n`);
  }

  // 4e. Task balancing — cap each task type using deterministic seeded Fisher-Yates shuffle
  const maxPerTask = config.maxPerTask ?? 0; // 0 = disabled
  const seed = config.seed ?? 42;
  let balancedUnits: VisualTrainingUnit[];
  let balancedDroppedCount = 0;
  const taskCounts: Record<string, string> = {};

  if (maxPerTask > 0) {
    const taskGroups = new Map<string, VisualTrainingUnit[]>();
    for (const unit of resFiltered) {
      let arr = taskGroups.get(unit.task);
      if (!arr) {
        arr = [];
        taskGroups.set(unit.task, arr);
      }
      arr.push(unit);
    }

    const rng = createSeededRng(seed);
    balancedUnits = [];
    const sortedTasks = [...taskGroups.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    for (const task of sortedTasks) {
      const units = taskGroups.get(task)!;
      if (units.length > maxPerTask) {
        const shuffled = [...units];
        for (let i = shuffled.length - 1; i > 0; i--) {
          const j = Math.floor(rng() * (i + 1));
          [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
        }
        balancedUnits.push(...shuffled.slice(0, maxPerTask));
        balancedDroppedCount += units.length - maxPerTask;
        taskCounts[task] = `${maxPerTask}/${units.length}`;
      } else {
        balancedUnits.push(...units);
        taskCounts[task] = `${units.length}/${units.length}`;
      }
    }

    if (options.emitLogs) {
      progress(config, `Balanced: ${Object.entries(taskCounts).map(([t, c]) => `${t}=${c}`).join(", ")}`);
    }
  } else {
    balancedUnits = resFiltered;
  }

  return {
    repoInfo,
    splitIsolation,
    allUnits,
    balancedUnits,
    droppedIncomplete,
    invalidImages,
    dedupCount,
    qualityFilteredCount,
    resolutionFilteredCount,
    balancedDroppedCount,
    minQuality,
    minRes,
    maxRes,
    maxPerTask,
    seed,
    triangleCompletionRate,
    taskCounts,
  };
}

function buildWarnings(
  collected: CollectedVisualUnits,
  preferencePairs: number,
  skippedUnits: number,
  dryRun: boolean,
): string[] {
  const warnings: string[] = [];
  const { repoInfo, splitIsolation, droppedIncomplete, dedupCount, qualityFilteredCount, resolutionFilteredCount, balancedDroppedCount, minQuality, minRes, maxRes, invalidImages, triangleCompletionRate } = collected;
  const suffix = dryRun ? " would be" : "";

  if (splitIsolation.excludedHoldoutAssets > 0) {
    warnings.push(`Isolated ${splitIsolation.excludedHoldoutAssets} sealed holdout asset(s) from output`);
  }
  if (splitIsolation.excludedSplitAssets > 0) {
    const targetLabel = splitIsolation.activeSplit ?? "train";
    warnings.push(`Excluded ${splitIsolation.excludedSplitAssets} asset(s) outside target split "${targetLabel}"`);
  }
  if (splitIsolation.excludedCrossSplitComparisons > 0) {
    warnings.push(`Excluded ${splitIsolation.excludedCrossSplitComparisons} cross-split or holdout comparison(s)`);
  }

  if (repoInfo.yield.orphanAssets > 0) {
    warnings.push(`${repoInfo.yield.orphanAssets} orphan assets (no metadata)`);
  }
  if (preferencePairs < 50) {
    warnings.push(`Only ${preferencePairs} preference pairs (recommend 200+ for DPO)`);
  }
  if (repoInfo.yield.recordCoverage < 0.5) {
    warnings.push(`Low record coverage: ${Math.round(repoInfo.yield.recordCoverage * 100)}%`);
  }
  if (skippedUnits > 0) {
    warnings.push(`${skippedUnits} units skipped due to format/write errors`);
  }
  if (droppedIncomplete > 0) {
    warnings.push(`${droppedIncomplete} units${suffix} dropped (incomplete triangle — use --allow-incomplete to keep)`);
  }
  if (dedupCount > 0) {
    warnings.push(`${dedupCount} duplicate units${suffix} deduped`);
  }
  if (qualityFilteredCount > 0) {
    warnings.push(`${qualityFilteredCount} units${suffix} filtered below quality threshold ${minQuality}`);
  }
  if (resolutionFilteredCount > 0) {
    warnings.push(`${resolutionFilteredCount} units${suffix} filtered outside resolution range [${minRes}-${maxRes}px]`);
  }
  if (balancedDroppedCount > 0) {
    warnings.push(`${balancedDroppedCount} units${suffix} dropped by maxPerTask=${collected.maxPerTask}`);
  }
  if (invalidImages > 0) {
    warnings.push(`${invalidImages} units reference invalid/missing images`);
  }
  if (triangleCompletionRate < 0.7) {
    warnings.push(`Low triangle completion: ${Math.round(triangleCompletionRate * 100)}% (target >90%)`);
  }
  return warnings;
}

function computeTrainability(written: number, preferencePairs: number): "good" | "marginal" | "insufficient" {
  if (written < 50) return "insufficient";
  if (written < 200 || preferencePairs < 50) return "marginal";
  return "good";
}

export async function runVisualPipeline(config: VisualPipelineConfigExt): Promise<VisualPipelineResult> {
  const collected = await collectAndFilterVisualUnits(config, {
    embed: config.embed,
    emitLogs: true,
  });
  const { repoInfo, balancedUnits } = collected;

  // 5. Format and write
  progress(config, `Writing ${config.format} output (${balancedUnits.length} units)...`);
  const formatter = getVisualFormatter(config.format);
  await mkdir(config.outputDir, { recursive: true });
  const outputPath = join(config.outputDir, "dataset.jsonl");
  const stream = createWriteStream(outputPath, { encoding: "utf-8" });
  const datasetHash = createHash("sha256");

  let classificationPairs = 0;
  let preferencePairs = 0;
  let critiquePairs = 0;
  let written = 0;
  let skippedUnits = 0;

  // Track unique source image paths for copying; when copying images into
  // <outputDir>/images/<relPath>, rewrite emitted unit paths to match.
  const imagePaths = new Set<string>();
  const prefixCopiedImages = config.copyImages && !config.embed;

  await new Promise<void>((resolveWrite, rejectWrite) => {
    stream.on("error", rejectWrite);

    for (const unit of balancedUnits) {
      try {
        const formatTarget = prefixCopiedImages
          ? {
              ...unit,
              images: unit.images.map((p) => {
                const norm = p.replace(/\\/g, "/");
                return norm.startsWith("images/") ? norm : `images/${norm}`;
              }),
              imageRefs: unit.imageRefs.map((ref) => {
                if (ref.base64 || !ref.path) return ref;
                const norm = ref.path.replace(/\\/g, "/");
                return { ...ref, path: norm.startsWith("images/") ? norm : `images/${norm}` };
              }),
            }
          : unit;
        const line = formatter.formatUnit(formatTarget);
        if (!line) continue;

        const chunk = line + "\n";
        datasetHash.update(chunk);
        stream.write(chunk);
        written++;

        if (unit.task === "classify") classificationPairs++;
        else if (unit.task === "preference" || unit.task === "contrastive") preferencePairs++;
        else if (unit.task === "critique") critiquePairs++;

        for (const ref of unit.imageRefs) {
          if (ref.path && ref.valid) imagePaths.add(ref.path);
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`Warning: Skipped unit ${unit.id || "unknown"}: ${message}\n`);
        skippedUnits++;
      }
    }

    stream.end(() => resolveWrite());
  });

  const datasetSha256 = datasetHash.digest("hex");

  // 6. Copy images to output folder (unless --embed or --no-copy-images)
  let imageDir: string | null = null;
  if (config.copyImages && !config.embed && imagePaths.size > 0) {
    imageDir = join(config.outputDir, "images");
    for (const relPath of imagePaths) {
      const src = join(config.repoPath, relPath);
      const dest = join(imageDir, relPath);
      await mkdir(dirname(dest), { recursive: true });
      try {
        await copyFile(src, dest);
      } catch {
        // Skip files that can't be copied
      }
    }
  }

  if (imageDir && imagePaths.size > 0) {
    progress(config, `Copied ${imagePaths.size} images to output directory`);
  }

  // 7. Write manifest (no leaked local filesystem path)
  const headSha = await getHeadSha(config.repoPath);
  const manifestPath = join(config.outputDir, "_manifest.json");
  await writeFile(manifestPath, JSON.stringify({
    schema_version: "3",
    tool_version: TOOL_VERSION,
    created_at: new Date().toISOString(),
    mode: "visual",
    source_repo: { name: config.repoName, commit_sha: headSha },
    dataset_sha256: datasetSha256,
    structure_tier: repoInfo.structureTier,
    format: config.format,
    extractors_used: config.extractors,
    synthetic_pairs: config.generateSyntheticPairs,
    embedded: config.embed,
    seed: collected.seed,
    split_isolation: {
      active_split: collected.splitIsolation.activeSplit,
      splits_detected: collected.splitIsolation.splitsDetected,
      excluded_holdout_assets: collected.splitIsolation.excludedHoldoutAssets,
      excluded_split_assets: collected.splitIsolation.excludedSplitAssets,
      excluded_cross_split_comparisons: collected.splitIsolation.excludedCrossSplitComparisons,
    },
    yield: repoInfo.yield,
    binding: {
      triangle_completion_rate: collected.triangleCompletionRate,
      dropped_incomplete: collected.droppedIncomplete,
      invalid_images: collected.invalidImages,
    },
    stats: {
      total_units: written,
      skipped_units: skippedUnits,
      deduped_units: collected.dedupCount,
      quality_filtered_units: collected.qualityFilteredCount,
      resolution_filtered_units: collected.resolutionFilteredCount,
      balanced_dropped_units: collected.balancedDroppedCount,
      classification: classificationPairs,
      preference: preferencePairs,
      critique: critiquePairs,
    },
  }, null, 2));

  const warnings = buildWarnings(collected, preferencePairs, skippedUnits, false);
  const trainability = computeTrainability(written, preferencePairs);

  return {
    structureTier: repoInfo.structureTier,
    totalAssets: repoInfo.yield.totalAssets,
    yield: repoInfo.yield,
    classificationPairs,
    preferencePairs,
    critiquePairs,
    totalTrainingUnits: written,
    droppedIncomplete: collected.droppedIncomplete,
    triangleCompletionRate: collected.triangleCompletionRate,
    imagesEmbedded: config.embed,
    invalidImages: collected.invalidImages,
    skippedUnits,
    outputPath,
    manifestPath,
    imageDir,
    splitIsolation: collected.splitIsolation,
    warnings,
    trainability,
  };
}

/** Dry-run: returns exact stats matching runVisualPipeline without writing files */
export async function inspectVisualPipeline(config: VisualPipelineConfigExt): Promise<VisualPipelineResult> {
  const collected = await collectAndFilterVisualUnits(config, {
    embed: false,
    emitLogs: false,
  });
  const { repoInfo, balancedUnits } = collected;
  const formatter = getVisualFormatter(config.format);

  let classificationPairs = 0;
  let preferencePairs = 0;
  let critiquePairs = 0;
  let written = 0;
  let skippedUnits = 0;

  for (const unit of balancedUnits) {
    try {
      const line = formatter.formatUnit(unit);
      if (!line) continue;
      written++;

      if (unit.task === "classify") classificationPairs++;
      else if (unit.task === "preference" || unit.task === "contrastive") preferencePairs++;
      else if (unit.task === "critique") critiquePairs++;
    } catch {
      skippedUnits++;
    }
  }

  const warnings = buildWarnings(collected, preferencePairs, skippedUnits, true);
  const trainability = computeTrainability(written, preferencePairs);

  return {
    structureTier: repoInfo.structureTier,
    totalAssets: repoInfo.yield.totalAssets,
    yield: repoInfo.yield,
    classificationPairs,
    preferencePairs,
    critiquePairs,
    totalTrainingUnits: written,
    droppedIncomplete: collected.droppedIncomplete,
    triangleCompletionRate: collected.triangleCompletionRate,
    imagesEmbedded: false,
    invalidImages: collected.invalidImages,
    skippedUnits,
    outputPath: "(dry run)",
    manifestPath: null,
    imageDir: null,
    splitIsolation: collected.splitIsolation,
    warnings,
    trainability,
  };
}

// ── Dedup helper ──

/** Compute a SHA-256 hash for a training unit based on its primary image ref + text content */
function computeUnitHash(unit: VisualTrainingUnit): string {
  const hash = createHash("sha256");

  // Primary image identity: use base64 if embedded, otherwise file path
  const primaryRef = unit.imageRefs[0];
  if (primaryRef) {
    if (primaryRef.base64) {
      hash.update(primaryRef.base64);
    } else {
      hash.update(primaryRef.path);
    }
  }

  // Text content from messages (assistant responses are the distinguishing signal)
  for (const msg of unit.messages) {
    if (msg.role === "assistant" && typeof msg.content === "string") {
      hash.update(msg.content);
    }
  }

  // Task type prevents cross-task collisions (same image, different task)
  hash.update(unit.task);

  return hash.digest("hex");
}
