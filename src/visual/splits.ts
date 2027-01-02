/** Split, partition, and sealed-holdout isolation helpers for the visual pipeline. */

import { RepoDatasetError } from "../errors.js";
import type {
  AssetRecord,
  ComparisonRecord,
  ExtractionYield,
  SplitIsolationSummary,
  VisualRepoInfo,
} from "../types.js";

export const HOLDOUT_SPLITS: ReadonlySet<string> = new Set([
  "holdout",
  "holdouts",
  "sealed",
  "sealed_holdout",
  "sealed-holdout",
  "sealed_holdouts",
  "sealed-holdouts",
]);

export const EVAL_SPLITS: ReadonlySet<string> = new Set([
  "val",
  "valid",
  "validation",
  "test",
  "eval",
  "evaluation",
  "dev",
]);

export const TRAIN_SPLITS: ReadonlySet<string> = new Set([
  "train",
  "training",
]);

/** Normalize a split/partition name to lowercase trimmed form, or null if absent. */
export function normalizeSplitName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

/** True when the split name denotes a sealed or holdout partition. */
export function isHoldoutSplit(split: string | null | undefined): boolean {
  const norm = normalizeSplitName(split);
  if (!norm) return false;
  return (
    HOLDOUT_SPLITS.has(norm) ||
    norm.startsWith("holdout_") ||
    norm.startsWith("holdout-") ||
    norm.startsWith("sealed_") ||
    norm.startsWith("sealed-")
  );
}

/** True when the split name denotes an evaluation partition (val/test/eval/dev). */
export function isEvalSplit(split: string | null | undefined): boolean {
  const norm = normalizeSplitName(split);
  if (!norm) return false;
  return EVAL_SPLITS.has(norm);
}

/** True when an asset is marked as a sealed holdout via flag or split name. */
export function isHoldoutAsset(asset: Pick<AssetRecord, "split" | "holdout">): boolean {
  return Boolean(asset.holdout) || isHoldoutSplit(asset.split);
}

/** True when an asset belongs to either a holdout or an evaluation split. */
export function isEvalOrHoldoutAsset(asset: Pick<AssetRecord, "split" | "holdout">): boolean {
  return isHoldoutAsset(asset) || isEvalSplit(asset.split);
}

/**
 * Infer split/holdout membership from directory segments in a relative path.
 * Excludes the filename itself so names like `test.png` are never misclassified.
 */
export function inferSplitFromPath(relPath: string): { split: string | null; holdout: boolean } {
  if (!relPath) return { split: null, holdout: false };
  const parts = relPath.toLowerCase().replace(/\\/g, "/").split("/");
  const dirParts = parts.slice(0, -1);

  for (const part of dirParts) {
    if (isHoldoutSplit(part)) return { split: part, holdout: true };
  }
  for (const part of dirParts) {
    if (isEvalSplit(part)) return { split: part, holdout: false };
  }
  for (const part of dirParts) {
    if (TRAIN_SPLITS.has(part)) return { split: "train", holdout: false };
  }
  return { split: null, holdout: false };
}

function asObj(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

/** Extract split/partition and holdout/sealed flags from a record JSON object. */
export function extractSplitAndHoldoutFromRecord(
  record: Record<string, unknown>,
): { split: string | null; holdout: boolean } {
  const judgment = asObj(record.judgment);
  const metadata = asObj(record.metadata);
  const provenance = asObj(record.provenance);

  const rawSplit =
    normalizeSplitName(record.split) ??
    normalizeSplitName(record.partition) ??
    normalizeSplitName(record.dataset_split) ??
    normalizeSplitName(judgment?.split) ??
    normalizeSplitName(judgment?.partition) ??
    normalizeSplitName(metadata?.split) ??
    normalizeSplitName(metadata?.partition) ??
    normalizeSplitName(provenance?.split) ??
    normalizeSplitName(provenance?.partition);

  const holdout =
    record.holdout === true ||
    record.sealed === true ||
    record.is_holdout === true ||
    record.is_sealed === true ||
    judgment?.holdout === true ||
    judgment?.sealed === true ||
    metadata?.holdout === true ||
    metadata?.sealed === true ||
    provenance?.holdout === true ||
    provenance?.sealed === true ||
    isHoldoutSplit(rawSplit);

  return { split: rawSplit, holdout };
}

/** Compute visual extraction yield metrics for an asset/comparison set. */
export function computeVisualYield(
  assets: AssetRecord[],
  comparisons: ComparisonRecord[],
): ExtractionYield {
  const total = assets.length;
  const withRecords = assets.filter((a) => a.record_path !== null).length;
  const withStatus = assets.filter((a) => a.status !== "unknown").length;
  const withCanonLinks = assets.filter((a) => a.canon_assertions.length > 0).length;

  const compAssetIds = new Set<string>();
  for (const c of comparisons) {
    compAssetIds.add(c.asset_a_id);
    compAssetIds.add(c.asset_b_id);
  }
  const inComparisons = assets.filter((a) => compAssetIds.has(a.id)).length;

  const explicitComps = comparisons.filter((c) => c.source === "human").length;
  const syntheticComps = comparisons.filter((c) => c.source === "synthetic_status_pair").length;

  const orphan = assets.filter((a) => a.status === "unknown" && !a.record_path).length;

  return {
    totalAssets: total,
    assetsWithRecords: withRecords,
    assetsWithStatus: withStatus,
    assetsInComparisons: inComparisons,
    assetsWithCanonLinks: withCanonLinks,
    orphanAssets: orphan,
    explicitComparisons: explicitComps,
    syntheticComparisons: syntheticComps,
    recordCoverage: total > 0 ? Math.round((withRecords / total) * 100) / 100 : 0,
    comparisonCoverage: total > 0 ? Math.round((inComparisons / total) * 100) / 100 : 0,
    wasteRate: total > 0 ? Math.round((orphan / total) * 100) / 100 : 0,
  };
}

export interface SplitFilterOptions {
  split?: string;
  excludeSplits?: string[];
}

/**
 * Filter a scanned VisualRepoInfo so sealed holdouts and non-target splits
 * never leak into training sets, comparisons, or synthetic DPO pairs.
 */
export function filterRepoInfoBySplit(
  repoInfo: VisualRepoInfo,
  options: SplitFilterOptions = {},
): { filtered: VisualRepoInfo; isolation: SplitIsolationSummary } {
  const requestedSplit = normalizeSplitName(options.split);
  if (requestedSplit && isHoldoutSplit(requestedSplit)) {
    throw new RepoDatasetError(
      "HOLDOUT_ISOLATION",
      `Cannot target sealed holdout split "${options.split}"`,
      "Sealed holdouts are strictly isolated and cannot be exported into training datasets.",
    );
  }

  const excludedSplits = new Set<string>();
  for (const raw of options.excludeSplits ?? []) {
    const norm = normalizeSplitName(raw);
    if (norm) excludedSplits.add(norm);
  }

  const detectedSet = new Set<string>(repoInfo.splitsDetected ?? []);
  for (const asset of repoInfo.assets) {
    const s = normalizeSplitName(asset.split);
    if (s) detectedSet.add(s);
    if (asset.holdout && !s) detectedSet.add("holdout");
  }
  const splitsDetected = [...detectedSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  let excludedHoldoutAssets = 0;
  let excludedSplitAssets = 0;
  const keptAssets: AssetRecord[] = [];
  const allAssetsById = new Map<string, AssetRecord>();

  for (const asset of repoInfo.assets) {
    allAssetsById.set(asset.id, asset);

    if (isHoldoutAsset(asset)) {
      excludedHoldoutAssets++;
      continue;
    }

    const assetSplit = normalizeSplitName(asset.split);
    if (assetSplit && excludedSplits.has(assetSplit)) {
      excludedSplitAssets++;
      continue;
    }

    if (requestedSplit) {
      if (assetSplit !== requestedSplit) {
        excludedSplitAssets++;
        continue;
      }
    } else if (isEvalSplit(assetSplit)) {
      excludedSplitAssets++;
      continue;
    }

    keptAssets.push(asset);
  }

  const allowedIds = new Set(keptAssets.map((a) => a.id));
  let excludedCrossSplitComparisons = 0;
  const keptComparisons: ComparisonRecord[] = [];

  for (const cmp of repoInfo.comparisons) {
    const assetA = cmp.asset_a_id ? allAssetsById.get(cmp.asset_a_id) : undefined;
    const assetB = cmp.asset_b_id ? allAssetsById.get(cmp.asset_b_id) : undefined;

    if ((assetA && isHoldoutAsset(assetA)) || (assetB && isHoldoutAsset(assetB))) {
      excludedCrossSplitComparisons++;
      continue;
    }

    const aExcluded = Boolean(assetA && !allowedIds.has(assetA.id));
    const bExcluded = Boolean(assetB && !allowedIds.has(assetB.id));
    if (aExcluded || bExcluded) {
      excludedCrossSplitComparisons++;
      continue;
    }

    const splitA = normalizeSplitName(assetA?.split);
    const splitB = normalizeSplitName(assetB?.split);
    if (splitA && splitB && splitA !== splitB) {
      excludedCrossSplitComparisons++;
      continue;
    }

    // Also guard comparison-only paths that are not in assets[]
    const inferredA = assetA ? { split: splitA, holdout: false } : inferSplitFromPath(cmp.asset_a_path);
    const inferredB = assetB ? { split: splitB, holdout: false } : inferSplitFromPath(cmp.asset_b_path);
    if (inferredA.holdout || inferredB.holdout) {
      excludedCrossSplitComparisons++;
      continue;
    }
    if (!requestedSplit && (isEvalSplit(inferredA.split) || isEvalSplit(inferredB.split))) {
      excludedCrossSplitComparisons++;
      continue;
    }
    if (
      requestedSplit &&
      ((inferredA.split && inferredA.split !== requestedSplit) ||
        (inferredB.split && inferredB.split !== requestedSplit))
    ) {
      excludedCrossSplitComparisons++;
      continue;
    }

    keptComparisons.push(cmp);
  }

  const activeSplit = requestedSplit ?? (splitsDetected.includes("train") ? "train" : null);

  return {
    filtered: {
      ...repoInfo,
      splitsDetected,
      assets: keptAssets,
      comparisons: keptComparisons,
      yield: computeVisualYield(keptAssets, keptComparisons),
    },
    isolation: {
      activeSplit,
      splitsDetected,
      excludedHoldoutAssets,
      excludedSplitAssets,
      excludedCrossSplitComparisons,
    },
  };
}
