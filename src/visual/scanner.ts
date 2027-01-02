/** Visual repo scanner — detects structure tier, scans assets/records/comparisons/canon */

import { readdir, stat, lstat, readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { join, dirname, extname, basename, relative, resolve, isAbsolute } from "node:path";
import type { AssetRecord, AssetImageInfo, ComparisonRecord, VisualRepoInfo, FileEntry, CanonAssertion } from "../types.js";
import { RepoDatasetError } from "../errors.js";
import { loadImage } from "./image.js";
import {
  computeVisualYield,
  extractSplitAndHoldoutFromRecord,
  inferSplitFromPath,
  isEvalSplit,
  isHoldoutSplit,
  normalizeSplitName,
} from "./splits.js";

/** Extended assertion shape preserving both legacy and style-dataset-lab fields. */
interface NormalizedCanonAssertion {
  rule_id: string;
  rule_text?: string;
  category?: string;
  verdict: "pass" | "fail" | "partial" | "skip";
  score?: number;
  rationale?: string;
  reviewer: string;
}

const EXCLUDED_ASSET_DIRS = new Set([
  "node_modules",
  "records",
  "comparisons",
  "splits",
  ".git",
  "exports",
  "dataset-output",
]);

const VALID_STATUSES = new Set<AssetRecord["status"]>([
  "approved",
  "rejected",
  "borderline",
  "wip",
  "unknown",
]);

const VALID_ASSERTION_VERDICTS = new Set<NormalizedCanonAssertion["verdict"]>([
  "pass",
  "fail",
  "partial",
  "skip",
]);

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function pickString(...candidates: unknown[]): string | undefined {
  for (const c of candidates) {
    if (typeof c === "string" && c.length > 0) return c;
  }
  return undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((x): x is string => typeof x === "string");
}

function normalizeCanonAssertions(raw: unknown[], fallbackReviewer?: string): CanonAssertion[] {
  const out: NormalizedCanonAssertion[] = [];
  for (const entry of raw) {
    const obj = asRecord(entry);
    if (!obj) continue;
    const ruleId = pickString(obj.rule_id);
    if (!ruleId) continue;

    const rawVerdict = typeof obj.verdict === "string" ? obj.verdict.toLowerCase() : "skip";
    const verdict = (VALID_ASSERTION_VERDICTS.has(rawVerdict as NormalizedCanonAssertion["verdict"])
      ? rawVerdict
      : "skip") as NormalizedCanonAssertion["verdict"];

    const normalized: NormalizedCanonAssertion = {
      rule_id: ruleId,
      verdict,
      reviewer: pickString(obj.reviewer, fallbackReviewer) || "unknown",
    };

    const ruleText = pickString(obj.rule_text, obj.rule);
    if (ruleText) normalized.rule_text = ruleText;

    const category = pickString(obj.category);
    if (category) normalized.category = category;

    if (typeof obj.score === "number" && Number.isFinite(obj.score)) {
      normalized.score = obj.score;
    }

    const rationale = pickString(obj.rationale);
    if (rationale) normalized.rationale = rationale;

    out.push(normalized);
  }
  return out as unknown as CanonAssertion[];
}

/** Only formats with built-in parsers in image.ts. Add new extensions here when a parser is added. */
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

const STATUS_FOLDERS: Record<string, AssetRecord["status"]> = {
  approved: "approved",
  rejected: "rejected",
  borderline: "borderline",
  wip: "wip",
  "work-in-progress": "wip",
  review: "wip",
  final: "approved",
  concepts: "wip",
  iterations: "wip",
};

export interface ScanOptions {
  embed?: boolean;
  validateImages?: boolean;
}

export async function scanVisualRepo(repoPath: string, options: ScanOptions = {}): Promise<VisualRepoInfo> {
  const { embed = false, validateImages = true } = options;
  const assets: AssetRecord[] = [];
  const comparisons: ComparisonRecord[] = [];
  const canonDocs: FileEntry[] = [];
  const rubricDocs: FileEntry[] = [];

  const isSdlabExport = await hasSdlabMetadata(repoPath);
  const sdlabParentRoot = isSdlabExport ? await resolveSdlabParentRoot(repoPath) : null;

  if (isSdlabExport) {
    // Frozen sdlab export package: metadata.jsonl is the authoritative inclusion list,
    // and symlinked images are resolved safely inside the export root (or parent sdlab project).
    await loadSdlabMetadata(repoPath, assets, sdlabParentRoot);
    if (validateImages) {
      await validateAssetImages(repoPath, assets, embed, true, sdlabParentRoot);
    }
  } else {
    // Standard visual repo: scan for image assets (skipping symlinks) and merge records/
    await scanAssets(repoPath, repoPath, assets);
    if (validateImages) {
      await validateAssetImages(repoPath, assets, embed, false);
    }
    await loadRecords(repoPath, assets);
  }

  // Load split/partition assignments from splits/*.jsonl (if present) and collect detected splits
  const splitsDetected = await loadSplits(repoPath, assets);

  // Scan for comparison JSONs
  await loadComparisons(repoPath, comparisons, assets);

  // Scan for canon/rubric docs
  await scanCanonDocs(repoPath, canonDocs, rubricDocs);

  // Determine structure tier
  const structureTier = detectStructureTier(assets, comparisons, canonDocs, isSdlabExport);

  // Compute yield
  const yieldStats = computeVisualYield(assets, comparisons);

  return {
    path: repoPath,
    name: basename(repoPath),
    structureTier,
    exportFormat: isSdlabExport ? "sdlab_export" : "repo",
    splitsDetected,
    assets,
    comparisons,
    canonDocs,
    rubricDocs,
    yield: yieldStats,
  };
}

async function hasSdlabMetadata(repoPath: string): Promise<boolean> {
  const metadataPath = join(repoPath, "metadata.jsonl");
  try {
    const st = await lstat(metadataPath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

const SDLAB_PROJECT_MARKERS = [
  "project.json",
  "config.json",
  "constitution.json",
  "rubric.json",
  "records",
  "splits",
  "assets",
];

/**
 * When scanning a `style-dataset-lab` export at `<projectRoot>/exports/<exportId>`,
 * locate the parent project directory so default relative symlinks under `images/`
 * remain contained within the parent project while rejecting escapes outside it.
 */
async function resolveSdlabParentRoot(repoPath: string): Promise<string | null> {
  const resolvedRepo = resolve(repoPath);
  const exportsParent = dirname(resolvedRepo);
  if (basename(exportsParent).toLowerCase() !== "exports") {
    return null;
  }

  const manifestPath = join(resolvedRepo, "manifest.json");
  try {
    const manifestStat = await lstat(manifestPath);
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) return null;
    const parsed = asRecord(JSON.parse(await readFile(manifestPath, "utf-8")));
    if (!parsed) return null;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
  }

  const projectRoot = dirname(exportsParent);
  if (projectRoot === exportsParent) return null;
  try {
    const rootStat = await lstat(projectRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
  } catch {
    return null;
  }

  for (const marker of SDLAB_PROJECT_MARKERS) {
    try {
      const st = await lstat(join(projectRoot, marker));
      if (!st.isSymbolicLink()) return projectRoot;
    } catch {
      continue;
    }
  }
  return null;
}

async function resolveSdlabImagePath(
  repoPath: string,
  id: string,
  rawAssetPath: string | undefined,
  extraAllowedRoot: string | null = null,
): Promise<string> {
  const candidates: string[] = [];
  const normalizedRaw = rawAssetPath ? rawAssetPath.replace(/\\/g, "/") : "";

  if (normalizedRaw) {
    const rawExt = extname(normalizedRaw).toLowerCase();
    if (IMAGE_EXTENSIONS.has(rawExt)) {
      candidates.push(`images/${id}${rawExt}`);
    }
  }
  for (const ext of IMAGE_EXTENSIONS) {
    candidates.push(`images/${id}${ext}`);
  }
  if (normalizedRaw) {
    const base = basename(normalizedRaw);
    if (base) candidates.push(`images/${base}`);
    candidates.push(normalizedRaw);
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (!isInsideRepo(repoPath, candidate, extraAllowedRoot)) continue;
    try {
      const st = await stat(join(repoPath, candidate));
      if (st.isFile()) return candidate;
    } catch {
      continue;
    }
  }

  if (normalizedRaw && isInsideRepo(repoPath, normalizedRaw, extraAllowedRoot)) {
    return normalizedRaw;
  }
  return "";
}

async function loadSdlabMetadata(
  repoPath: string,
  assets: AssetRecord[],
  sdlabParentRoot: string | null = null,
): Promise<void> {
  const metadataPath = join(repoPath, "metadata.jsonl");
  let raw: string;
  try {
    raw = await readFile(metadataPath, "utf-8");
  } catch {
    return;
  }

  const lines = raw.split(/\r?\n/);
  let malformedCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        malformedCount++;
        continue;
      }
      const record = parsed as Record<string, unknown>;
      const rawAssetPath = pickString(record.asset_path, asRecord(record.canon)?.asset_path);
      const id =
        pickString(record.id, record.record_id) ??
        (rawAssetPath ? basename(rawAssetPath, extname(rawAssetPath)) : `row_${i + 1}`);
      const resolvedPath = await resolveSdlabImagePath(repoPath, id, rawAssetPath, sdlabParentRoot);
      const asset = recordToAsset(record, id, "metadata.jsonl", repoPath);
      asset.asset_path = resolvedPath;
      if (!asset.view && resolvedPath) {
        asset.view = inferViewFromFilename(basename(resolvedPath));
      }
      if (asset.status === "unknown" && rawAssetPath) {
        const inferred = inferStatusFromPath(rawAssetPath.replace(/\\/g, "/"));
        if (inferred) {
          asset.status = inferred;
          asset.status_source = "folder";
        }
      }
      if (!asset.split && rawAssetPath) {
        const pathSplit = inferSplitFromPath(rawAssetPath);
        if (pathSplit.split) asset.split = pathSplit.split;
        if (pathSplit.holdout) asset.holdout = true;
      }
      assets.push(asset);
    } catch {
      malformedCount++;
    }
  }

  assets.sort((a, b) => compareNames(a.id, b.id));

  if (malformedCount > 0) {
    process.stderr.write(`Warning: Skipped ${malformedCount} malformed line(s) in metadata.jsonl\n`);
  }
}

function extractHoldoutIdsFromJson(parsed: unknown): string[] | null {
  const rawList = Array.isArray(parsed)
    ? parsed
    : (() => {
        const obj = asRecord(parsed);
        if (!obj) return null;
        const candidate = obj.sealed_holdout_ids ?? obj.holdout_ids ?? obj.ids ?? obj.records;
        return Array.isArray(candidate) ? candidate : null;
      })();
  if (!rawList) return null;

  const ids: string[] = [];
  for (const item of rawList) {
    if (typeof item === "string" && item.trim().length > 0) {
      ids.push(item.trim());
    } else {
      const rec = asRecord(item);
      const id = rec ? pickString(rec.record_id, rec.id, rec.asset_id) : undefined;
      if (id) ids.push(id);
    }
  }
  return ids;
}

function applySplitAssignment(
  asset: AssetRecord,
  splitName: string,
  markHoldout: boolean,
  assetsByPath: Map<string, AssetRecord[]>,
): void {
  const targets = new Set<AssetRecord>([asset]);
  if (asset.asset_path) {
    const normPath = asset.asset_path.replace(/\\/g, "/");
    for (const sibling of assetsByPath.get(normPath) ?? []) {
      targets.add(sibling);
    }
  }

  for (const target of targets) {
    const isNewHoldout = markHoldout || isHoldoutSplit(splitName);
    if (isNewHoldout) {
      target.holdout = true;
      target.split = isHoldoutSplit(splitName) ? splitName : (target.split ?? "holdout");
      continue;
    }
    if (target.holdout || isHoldoutSplit(target.split)) continue;
    if (isEvalSplit(target.split) && !isEvalSplit(splitName)) continue;
    target.split = splitName;
  }
}

async function loadSealedHoldouts(
  repoPath: string,
  assetMap: Map<string, AssetRecord>,
  assetsByPath: Map<string, AssetRecord[]>,
  detected: Set<string>,
): Promise<void> {
  const candidates = [
    join(repoPath, "sealed-holdouts.json"),
    join(repoPath, "splits", "sealed-holdouts.json"),
  ];
  for (const candidatePath of candidates) {
    let st;
    try {
      st = await lstat(candidatePath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      throw new RepoDatasetError(
        "HOLDOUT_ISOLATION",
        `Unable to inspect sealed holdouts file "${relative(repoPath, candidatePath)}"`,
        "Fix permissions on sealed-holdouts.json so sealed holdouts can be verified.",
      );
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new RepoDatasetError(
        "HOLDOUT_ISOLATION",
        `Refusing non-regular or symlinked sealed holdouts file "${relative(repoPath, candidatePath)}"`,
        "Replace sealed-holdouts.json with a regular JSON file inside the repository.",
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(candidatePath, "utf-8"));
    } catch {
      throw new RepoDatasetError(
        "HOLDOUT_ISOLATION",
        `Malformed JSON in sealed holdouts file "${relative(repoPath, candidatePath)}"`,
        "Repair sealed-holdouts.json so sealed holdouts cannot leak into training datasets.",
      );
    }

    const ids = extractHoldoutIdsFromJson(parsed);
    if (ids === null) {
      throw new RepoDatasetError(
        "HOLDOUT_ISOLATION",
        `Invalid sealed holdouts schema in "${relative(repoPath, candidatePath)}"`,
        "Expected a JSON array or an object with sealed_holdout_ids / holdout_ids.",
      );
    }

    if (ids.length > 0) {
      detected.add("holdout");
      for (const id of ids) {
        const asset = assetMap.get(id);
        if (asset) {
          applySplitAssignment(asset, "holdout", true, assetsByPath);
        }
      }
    }
  }
}

function splitPriority(splitName: string): number {
  if (isHoldoutSplit(splitName)) return 2;
  if (isEvalSplit(splitName)) return 1;
  return 0;
}

async function collectSplitJsonlFiles(
  repoPath: string,
  dirPath: string,
  out: Array<{ fullPath: string; splitName: string }>,
  maxDepth: number = 4,
): Promise<void> {
  if (maxDepth <= 0) return;
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => compareNames(a.name, b.name));

  const dirFiles: Array<{ fullPath: string; splitName: string }> = [];
  const subdirs: string[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
    const fullPath = join(dirPath, entry.name);
    const relPath = relative(repoPath, fullPath).replace(/\\/g, "/");
    if (!isInsideRepo(repoPath, relPath)) continue;

    if (entry.isDirectory()) {
      subdirs.push(fullPath);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      const splitName = normalizeSplitName(basename(entry.name, ".jsonl"));
      if (splitName) dirFiles.push({ fullPath, splitName });
    }
  }

  dirFiles.sort((a, b) => {
    const prioDiff = splitPriority(a.splitName) - splitPriority(b.splitName);
    return prioDiff !== 0 ? prioDiff : compareNames(a.fullPath, b.fullPath);
  });
  out.push(...dirFiles);

  for (const subdir of subdirs) {
    await collectSplitJsonlFiles(repoPath, subdir, out, maxDepth - 1);
  }
}

async function loadSplits(repoPath: string, assets: AssetRecord[]): Promise<string[]> {
  const detected = new Set<string>();
  const assetMap = new Map<string, AssetRecord>();
  const assetsByPath = new Map<string, AssetRecord[]>();
  for (const asset of assets) {
    assetMap.set(asset.id, asset);
    if (asset.asset_path) {
      const normPath = asset.asset_path.replace(/\\/g, "/");
      const list = assetsByPath.get(normPath) ?? [];
      list.push(asset);
      assetsByPath.set(normPath, list);
    }
    const s = normalizeSplitName(asset.split);
    if (s) detected.add(s);
    if (asset.holdout && !s) detected.add("holdout");
  }

  // Always load sealed-holdouts.json (root and splits/) before split files so holdouts fail closed.
  await loadSealedHoldouts(repoPath, assetMap, assetsByPath, detected);

  const splitsDir = join(repoPath, "splits");
  try {
    const dirStat = await lstat(splitsDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return [...detected].sort(compareNames);
    }
  } catch {
    return [...detected].sort(compareNames);
  }

  const splitFiles: Array<{ fullPath: string; splitName: string }> = [];
  await collectSplitJsonlFiles(repoPath, splitsDir, splitFiles);

  for (const { fullPath, splitName } of splitFiles) {
    let raw: string;
    try {
      raw = await readFile(fullPath, "utf-8");
    } catch {
      continue;
    }

    const lines = raw.split(/\r?\n/);
    let hadEntries = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        const obj = asRecord(parsed);
        if (!obj) continue;
        const recordId = pickString(obj.record_id, obj.id, obj.asset_id);
        if (!recordId) continue;
        hadEntries = true;
        const asset = assetMap.get(recordId);
        if (asset) {
          const markHoldout = isHoldoutSplit(splitName) || obj.holdout === true || obj.sealed === true;
          applySplitAssignment(asset, splitName, markHoldout, assetsByPath);
        }
      } catch {
        continue;
      }
    }
    if (hadEntries) detected.add(splitName);
  }

  return [...detected].sort(compareNames);
}

// ── Asset scanning ──

async function scanAssets(rootPath: string, dirPath: string, assets: AssetRecord[], maxDepth: number = 20): Promise<void> {
  if (maxDepth <= 0) {
    const relPath = relative(rootPath, dirPath).replace(/\\/g, "/");
    process.stderr.write(`Warning: Maximum scan depth reached at ${relPath} — deeper directories skipped\n`);
    return;
  }

  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  entries.sort((a, b) => compareNames(a.name, b.name));

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isSymbolicLink()) continue; // V-F002: skip symlinks
    const fullPath = join(dirPath, entry.name);
    const relPath = relative(rootPath, fullPath).replace(/\\/g, "/");

    if (entry.isDirectory()) {
      // Skip non-asset and output directories so repeat runs never self-ingest
      if (EXCLUDED_ASSET_DIRS.has(entry.name.toLowerCase())) continue;
      await scanAssets(rootPath, fullPath, assets, maxDepth - 1);
    } else if (entry.isFile() && isImageFile(entry.name)) {
      const status = inferStatusFromPath(relPath);
      const { split, holdout } = inferSplitFromPath(relPath);
      const id = basename(entry.name, extname(entry.name));

      assets.push({
        id,
        asset_path: relPath,
        status: status || "unknown",
        status_source: status ? "folder" : "inferred",
        lane: null,
        faction: null,
        view: inferViewFromFilename(entry.name),
        tags: {},
        must_have: [],
        must_not_have: [],
        canon_explanation: null,
        failure_modes: [],
        neighbors: [],
        canon_assertions: [],
        record_path: null,
        metadata_confidence: status ? 0.6 : 0.2,
        split,
        holdout,
      });
    }
  }
}

// ── Record loading ──

async function loadRecords(repoPath: string, assets: AssetRecord[]): Promise<void> {
  const recordsDir = join(repoPath, "records");
  try {
    const dirStat = await lstat(recordsDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
  } catch {
    return; // No records directory
  }

  let entries;
  try {
    entries = await readdir(recordsDir, { withFileTypes: true });
  } catch {
    return; // No records directory
  }
  entries.sort((a, b) => compareNames(a.name, b.name));

  // Build lookup by asset id
  const assetMap = new Map<string, AssetRecord>();
  for (const asset of assets) {
    assetMap.set(asset.id, asset);
  }

  const parseFailures: { file: string; reason: string }[] = [];

  for (const entry of entries) {
    const file = entry.name;
    if (!file.endsWith(".json")) continue;
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    const fullPath = join(recordsDir, file);
    const relPath = relative(repoPath, fullPath).replace(/\\/g, "/");
    if (!isInsideRepo(repoPath, relPath)) continue;
    try {
      const raw = await readFile(fullPath, "utf-8");
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        parseFailures.push({ file, reason: "record must be a JSON object" });
        continue;
      }
      const record = parsed as Record<string, unknown>;

      const id = typeof record.id === "string" && record.id ? record.id : basename(file, ".json");
      const existing = assetMap.get(id);

      if (existing) {
        // Merge record data into existing asset
        mergeRecord(existing, record, relPath);
      } else {
        // Record exists but no matching image found — create asset entry anyway
        assets.push(recordToAsset(record, id, relPath, repoPath));
      }
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      parseFailures.push({ file, reason });
    }
  }

  if (parseFailures.length > 0) {
    const names = parseFailures.map((f) => f.file);
    const preview = names.length <= 3 ? names.join(", ") : `${names.slice(0, 3).join(", ")}, ...`;
    process.stderr.write(`Warning: Skipped ${parseFailures.length} malformed record files (${preview})\n`);
  }
}

function mergeRecord(asset: AssetRecord, record: Record<string, unknown>, recordPath: string): void {
  asset.record_path = recordPath;
  asset.metadata_confidence = 0.9;

  const judgment = asRecord(record.judgment);
  const canon = asRecord(record.canon);
  const identity = asRecord(record.identity);
  const taxonomy = asRecord(record.taxonomy);

  const rawStatus = pickString(record.status, judgment?.status);
  if (rawStatus) {
    asset.status = VALID_STATUSES.has(rawStatus as AssetRecord["status"])
      ? (rawStatus as AssetRecord["status"])
      : "unknown";
    asset.status_source = "record";
  }

  const lane = pickString(record.lane, canon?.lane, taxonomy?.lane, record.detected_lane);
  if (lane) asset.lane = lane;

  const faction = pickString(record.faction, canon?.faction, identity?.faction, taxonomy?.faction, record.detected_group);
  if (faction) asset.faction = faction;

  const splitInfo = extractSplitAndHoldoutFromRecord(record);
  if (splitInfo.split) asset.split = splitInfo.split;
  if (splitInfo.holdout) asset.holdout = true;

  const view = pickString(record.view, canon?.view, identity?.view, taxonomy?.view);
  if (view) asset.view = view;

  const rawTags = record.tags ?? canon?.tags;
  if (rawTags !== undefined) {
    const parsedTags = sanitizeTags(rawTags);
    if (Object.keys(parsedTags).length > 0) asset.tags = parsedTags;
  }

  const parsedScores = extractRubricScores(record, judgment);
  if (parsedScores) asset.scores = parsedScores;

  const mustHave = asStringArray(record.must_have) ?? asStringArray(canon?.must_have);
  if (mustHave) asset.must_have = mustHave;

  const mustNotHave = asStringArray(record.must_not_have) ?? asStringArray(canon?.must_not_have);
  if (mustNotHave) asset.must_not_have = mustNotHave;

  const explanation = pickString(
    record.canon_explanation,
    judgment?.explanation,
    canon?.canon_explanation,
    canon?.explanation,
    judgment?.improvement_notes,
  );
  if (explanation) asset.canon_explanation = explanation;

  const failureModes = asStringArray(record.failure_modes) ?? asStringArray(judgment?.failure_modes);
  if (failureModes) asset.failure_modes = failureModes;

  const neighbors = asStringArray(record.neighbors);
  if (neighbors) asset.neighbors = neighbors;

  const rawAssertions = Array.isArray(record.canon_assertions)
    ? record.canon_assertions
    : Array.isArray(canon?.canon_assertions)
      ? canon.canon_assertions
      : Array.isArray(canon?.assertions)
        ? canon.assertions
        : undefined;
  const fallbackReviewer = pickString(judgment?.reviewer, record.reviewer);
  if (rawAssertions) {
    asset.canon_assertions = normalizeCanonAssertions(rawAssertions, fallbackReviewer);
  }

  if (typeof judgment?.confidence === "number" && Number.isFinite(judgment.confidence)) {
    asset.metadata_confidence = Math.max(0, Math.min(1, judgment.confidence));
  }
}

function sanitizeTags(raw: unknown): Record<string, string[]> {
  if (Array.isArray(raw)) {
    const items = raw.filter((x): x is string => typeof x === "string" && x.length > 0);
    return items.length > 0 ? { general: items } : {};
  }
  const obj = asRecord(raw);
  if (!obj) return {};
  const entries: Array<[string, string[]]> = [];
  for (const [k, v] of Object.entries(obj)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (Array.isArray(v)) {
      entries.push([k, v.filter((x): x is string => typeof x === "string")]);
    }
  }
  return Object.fromEntries(entries);
}

function extractRubricScores(
  record: Record<string, unknown>,
  judgment: Record<string, unknown> | undefined,
): Record<string, number> | undefined {
  const raw =
    asRecord(record.scores) ??
    asRecord(record.rubric_scores) ??
    asRecord(judgment?.scores) ??
    asRecord(judgment?.rubric_scores);
  if (!raw) return undefined;
  const entries: Array<[string, number]> = [];
  for (const [k, v] of Object.entries(raw)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (typeof v === "number" && Number.isFinite(v)) {
      entries.push([k, v]);
    }
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function recordToAsset(record: Record<string, unknown>, id: string, recordPath: string, repoPath?: string): AssetRecord {
  const judgment = asRecord(record.judgment);
  const canon = asRecord(record.canon);
  const identity = asRecord(record.identity);
  const taxonomy = asRecord(record.taxonomy);

  let assetPath = pickString(record.asset_path, canon?.asset_path) ?? "";
  // V-F001: sanitize asset_path from user-supplied JSON
  if (repoPath && assetPath && !isInsideRepo(repoPath, assetPath)) {
    assetPath = ""; // path escapes repo — clear it
  }

  const rawStatus = pickString(record.status, judgment?.status) ?? "";
  const rawTags = record.tags ?? canon?.tags;
  const parsedScores = extractRubricScores(record, judgment);
  const rawAssertions = Array.isArray(record.canon_assertions)
    ? record.canon_assertions
    : Array.isArray(canon?.canon_assertions)
      ? canon.canon_assertions
      : Array.isArray(canon?.assertions)
        ? canon.assertions
        : [];
  const fallbackReviewer = pickString(judgment?.reviewer, record.reviewer);
  const confidence = typeof judgment?.confidence === "number" && Number.isFinite(judgment.confidence)
    ? Math.max(0, Math.min(1, judgment.confidence))
    : 0.8;

  const splitInfo = extractSplitAndHoldoutFromRecord(record);
  const pathSplitInfo = inferSplitFromPath(assetPath);

  return {
    id,
    asset_path: assetPath,
    status: VALID_STATUSES.has(rawStatus as AssetRecord["status"])
      ? (rawStatus as AssetRecord["status"])
      : "unknown",
    status_source: "record",
    lane: pickString(record.lane, canon?.lane, taxonomy?.lane, record.detected_lane) ?? null,
    faction: pickString(record.faction, canon?.faction, identity?.faction, taxonomy?.faction, record.detected_group) ?? null,
    view: pickString(record.view, canon?.view, identity?.view, taxonomy?.view) ?? null,
    tags: rawTags !== undefined ? sanitizeTags(rawTags) : {},
    must_have: asStringArray(record.must_have) ?? asStringArray(canon?.must_have) ?? [],
    must_not_have: asStringArray(record.must_not_have) ?? asStringArray(canon?.must_not_have) ?? [],
    canon_explanation: pickString(
      record.canon_explanation,
      judgment?.explanation,
      canon?.canon_explanation,
      canon?.explanation,
      judgment?.improvement_notes,
    ) ?? null,
    failure_modes: asStringArray(record.failure_modes) ?? asStringArray(judgment?.failure_modes) ?? [],
    neighbors: asStringArray(record.neighbors) ?? [],
    canon_assertions: normalizeCanonAssertions(rawAssertions, fallbackReviewer),
    ...(parsedScores && { scores: parsedScores }),
    record_path: recordPath,
    metadata_confidence: confidence,
    split: splitInfo.split ?? pathSplitInfo.split,
    holdout: splitInfo.holdout || pathSplitInfo.holdout,
  };
}

// ── Comparison loading ──

async function loadComparisons(repoPath: string, comparisons: ComparisonRecord[], assets: AssetRecord[]): Promise<void> {
  const compDir = join(repoPath, "comparisons");
  try {
    const dirStat = await lstat(compDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
  } catch {
    return;
  }

  let entries;
  try {
    entries = await readdir(compDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => compareNames(a.name, b.name));

  const assetMap = new Map<string, AssetRecord>();
  for (const a of assets) assetMap.set(a.id, a);

  for (const entry of entries) {
    const file = entry.name;
    if (!file.endsWith(".json")) continue;
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    const fullPath = join(compDir, file);
    const relPath = relative(repoPath, fullPath).replace(/\\/g, "/");
    if (!isInsideRepo(repoPath, relPath)) continue;
    try {
      const raw = await readFile(fullPath, "utf-8");
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const cmp = parsed as Record<string, unknown>;
      const id = typeof cmp.id === "string" && cmp.id ? cmp.id : basename(file, ".json");

      const aId = typeof cmp.asset_a === "string" ? cmp.asset_a : typeof cmp.asset_a_id === "string" ? cmp.asset_a_id : "";
      const bId = typeof cmp.asset_b === "string" ? cmp.asset_b : typeof cmp.asset_b_id === "string" ? cmp.asset_b_id : "";
      const assetA = aId ? assetMap.get(aId) : undefined;
      const assetB = bId ? assetMap.get(bId) : undefined;

      // V-F001: sanitize comparison paths from user-supplied JSON
      let aPath: string = assetA?.asset_path || (typeof cmp.asset_a_path === "string" ? cmp.asset_a_path : "");
      let bPath: string = assetB?.asset_path || (typeof cmp.asset_b_path === "string" ? cmp.asset_b_path : "");
      if (aPath && !isInsideRepo(repoPath, aPath)) aPath = "";
      if (bPath && !isInsideRepo(repoPath, bPath)) bPath = "";

      let chosen: string = typeof cmp.chosen === "string" ? cmp.chosen : typeof cmp.winner === "string" ? cmp.winner : "tie";
      if (!["a", "b", "tie"].includes(chosen)) chosen = "tie";
      let source: string = typeof cmp.source === "string" ? cmp.source : "human";
      if (!["human", "synthetic_status_pair", "model"].includes(source)) source = "human";

      comparisons.push({
        id,
        asset_a_id: aId,
        asset_b_id: bId,
        asset_a_path: aPath,
        asset_b_path: bPath,
        chosen: chosen as ComparisonRecord["chosen"],
        source: source as ComparisonRecord["source"],
        reasoning: typeof cmp.reasoning === "string" && cmp.reasoning ? cmp.reasoning : typeof cmp.reason === "string" && cmp.reason ? cmp.reason : null,
        criteria_scores: cmp.criteria_scores && typeof cmp.criteria_scores === "object" && !Array.isArray(cmp.criteria_scores)
          ? (Object.fromEntries(
              Object.entries(cmp.criteria_scores as Record<string, unknown>)
                .filter(([k]) => k !== "__proto__" && k !== "constructor" && k !== "prototype"),
            ) as ComparisonRecord["criteria_scores"])
          : {},
        rubric_citations: Array.isArray(cmp.rubric_citations)
          ? (cmp.rubric_citations as ComparisonRecord["rubric_citations"])
          : [],
        reviewer: typeof cmp.reviewer === "string" && cmp.reviewer ? cmp.reviewer : null,
        reviewed_at: typeof cmp.reviewed_at === "string" && cmp.reviewed_at ? cmp.reviewed_at : null,
      });
    } catch {
      // Skip malformed
    }
  }
}

// ── Canon doc scanning ──

const CANON_JSON_RE = /(?:constitution|rubric|review|checklist)/i;

function classifyCanonFilename(lowerName: string): "rubric" | "canon" {
  if (lowerName.includes("rubric") || lowerName.includes("review") || lowerName.includes("checklist")) {
    return "rubric";
  }
  return "canon";
}

async function scanCanonDocs(repoPath: string, canonDocs: FileEntry[], rubricDocs: FileEntry[]): Promise<void> {
  for (const dirName of ["canon", "docs"]) {
    await scanCanonDir(repoPath, join(repoPath, dirName), canonDocs, rubricDocs, 10);
  }
  await scanRootCanonJson(repoPath, canonDocs, rubricDocs);
}

async function scanRootCanonJson(
  repoPath: string,
  canonDocs: FileEntry[],
  rubricDocs: FileEntry[],
): Promise<void> {
  let entries;
  try {
    entries = await readdir(repoPath, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => compareNames(a.name, b.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.isSymbolicLink() || !entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (!lower.endsWith(".json") || !CANON_JSON_RE.test(lower)) continue;
    const fullPath = join(repoPath, entry.name);
    const relPath = relative(repoPath, fullPath).replace(/\\/g, "/");
    if (!isInsideRepo(repoPath, relPath)) continue;
    let size = 0;
    try {
      const s = await stat(fullPath);
      size = s.size;
    } catch { continue; }
    const fileEntry: FileEntry = { path: fullPath, relativePath: relPath, language: "json", size };
    if (classifyCanonFilename(lower) === "rubric") {
      rubricDocs.push(fileEntry);
    } else {
      canonDocs.push(fileEntry);
    }
  }
}

async function scanCanonDir(
  repoPath: string,
  dirPath: string,
  canonDocs: FileEntry[],
  rubricDocs: FileEntry[],
  maxDepth: number,
): Promise<void> {
  if (maxDepth <= 0) return;
  try {
    const dirStat = await lstat(dirPath);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
  } catch {
    return;
  }

  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => compareNames(a.name, b.name));

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isSymbolicLink()) continue;
    const fullPath = join(dirPath, entry.name);
    const relPath = relative(repoPath, fullPath).replace(/\\/g, "/");
    if (!isInsideRepo(repoPath, relPath)) continue;

    if (entry.isDirectory()) {
      await scanCanonDir(repoPath, fullPath, canonDocs, rubricDocs, maxDepth - 1);
    } else if (entry.isFile()) {
      const lower = entry.name.toLowerCase();
      const isMd = lower.endsWith(".md");
      const isCanonJson = lower.endsWith(".json") && CANON_JSON_RE.test(lower);
      if (!isMd && !isCanonJson) continue;

      let size = 0;
      try {
        const s = await stat(fullPath);
        size = s.size;
      } catch { continue; }

      const fileEntry: FileEntry = {
        path: fullPath,
        relativePath: relPath,
        language: isMd ? "markdown" : "json",
        size,
      };

      if (classifyCanonFilename(lower) === "rubric") {
        rubricDocs.push(fileEntry);
      } else {
        canonDocs.push(fileEntry);
      }
    }
  }
}

// ── Structure detection ──

function detectStructureTier(
  assets: AssetRecord[],
  comparisons: ComparisonRecord[],
  canonDocs: FileEntry[],
  isSdlabExport: boolean = false,
): "perfect" | "structured" | "partial" | "messy" {
  const hasRecords = assets.some((a) => a.record_path !== null);
  const hasComparisons = comparisons.length > 0;
  const hasCanon = canonDocs.length > 0;
  const hasStatusFolders = assets.some((a) => a.status_source === "folder" && a.status !== "unknown");

  if (hasRecords && hasComparisons && hasCanon) return "perfect";
  if (isSdlabExport && hasRecords) return "structured";
  if (hasStatusFolders && (hasRecords || hasCanon)) return "structured";
  if (hasStatusFolders) return "partial";
  return "messy";
}

// ── Image validation ──

async function validateAssetImages(
  repoPath: string,
  assets: AssetRecord[],
  embed: boolean,
  allowSafeSymlinks: boolean = false,
  extraAllowedRoot: string | null = null,
): Promise<void> {
  for (const asset of assets) {
    if (!asset.asset_path) continue;
    if (!isInsideRepo(repoPath, asset.asset_path, allowSafeSymlinks ? extraAllowedRoot : null)) {
      asset.image = { format: "png", width: 0, height: 0, bytes: 0, valid: false, error: "path escapes repository" };
      continue;
    }
    const fullPath = join(repoPath, asset.asset_path);
    try {
      if (allowSafeSymlinks) {
        // isInsideRepo already verified canonical realpath containment inside repoPath
        const st = await stat(fullPath);
        if (!st.isFile()) {
          asset.image = { format: "png", width: 0, height: 0, bytes: 0, valid: false, error: "non-file skipped" };
          continue;
        }
      } else {
        const st = await lstat(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          asset.image = { format: "png", width: 0, height: 0, bytes: 0, valid: false, error: "symlink or non-file skipped" };
          continue;
        }
      }
    } catch {
      asset.image = { format: "png", width: 0, height: 0, bytes: 0, valid: false, error: "file not found" };
      continue;
    }
    const result = await loadImage(fullPath, embed);

    if (!result) {
      asset.image = { format: "png", width: 0, height: 0, bytes: 0, valid: false, error: "file not found" };
      continue;
    }

    const info: AssetImageInfo = {
      format: result.format,
      width: result.width,
      height: result.height,
      bytes: result.bytes,
      valid: result.valid,
    };

    if (result.reason) info.error = result.reason;
    if ("base64" in result && result.base64) info.base64 = (result as { base64: string }).base64;

    asset.image = info;
  }
}

// ── Helpers ──

function isImageFile(filename: string): boolean {
  return IMAGE_EXTENSIONS.has(extname(filename).toLowerCase());
}

function inferStatusFromPath(relPath: string): AssetRecord["status"] | null {
  const parts = relPath.toLowerCase().split("/");
  for (const part of parts) {
    if (Object.hasOwn(STATUS_FOLDERS, part)) return STATUS_FOLDERS[part];
  }
  return null;
}

function isLexicallyInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  const escaped = rel === ".." || rel.startsWith("../") || rel.startsWith("..\\");
  return !escaped && !isAbsolute(rel);
}

function tryRealpathNearest(p: string): { real: string; remainder: string[] } | null {
  const remainder: string[] = [];
  let current = p;
  while (true) {
    try {
      return { real: realpathSync(current), remainder };
    } catch {
      const parent = dirname(current);
      if (parent === current) return null;
      remainder.unshift(basename(current));
      current = parent;
    }
  }
}

/** Returns true if `filePath` resolves inside `root` (or `extraAllowedRoot` for sdlab export `images/`). */
export function isInsideRepo(root: string, filePath: string, extraAllowedRoot: string | null = null): boolean {
  if (!filePath || filePath.includes("\0")) return false;
  // Reject Windows drive-letter paths (e.g. C:\...) and UNC/network paths on all platforms
  if (/^[A-Za-z]:/.test(filePath) || filePath.startsWith("\\\\") || filePath.startsWith("//")) {
    return false;
  }
  const normalized = filePath.replace(/\\/g, "/");
  if (normalized.startsWith("/")) return false;
  const resolvedRoot = resolve(root);
  const resolvedPath = resolve(root, normalized);
  if (!isLexicallyInside(resolvedRoot, resolvedPath)) return false;

  try {
    const realRoot = realpathSync(resolvedRoot);
    const nearest = tryRealpathNearest(resolvedPath);
    if (!nearest) return true;
    const realTarget = nearest.remainder.length > 0
      ? resolve(nearest.real, ...nearest.remainder)
      : nearest.real;
    if (isLexicallyInside(realRoot, realTarget)) return true;
    if (extraAllowedRoot && normalized.startsWith("images/")) {
      const realExtra = realpathSync(resolve(extraAllowedRoot));
      return isLexicallyInside(realExtra, realTarget);
    }
    return false;
  } catch {
    // Root does not exist yet — fall back to lexical check
    return true;
  }
}

function inferViewFromFilename(filename: string): string | null {
  const lower = filename.toLowerCase();
  if (lower.includes("front")) return "front";
  if (lower.includes("back")) return "back";
  if (lower.includes("side")) return "side";
  if (lower.includes("34") || lower.includes("three_quarter")) return "front_34";
  return null;
}
