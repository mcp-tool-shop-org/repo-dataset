import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, writeFile, mkdir, rm, readFile, symlink, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { scanVisualRepo } from "../../visual/scanner.js";
import { runVisualPipeline, inspectVisualPipeline } from "../../visual/runner.js";
import {
  extractAssetRecords,
  extractComparisons,
  generateSyntheticPairs,
  extractConstitutionLinked,
  extractSetCoherence,
} from "../../visual/extractors.js";
import {
  normalizeSplitName,
  isHoldoutSplit,
  isEvalSplit,
  isHoldoutAsset,
  isEvalOrHoldoutAsset,
  inferSplitFromPath,
  extractSplitAndHoldoutFromRecord,
  filterRepoInfoBySplit,
} from "../../visual/splits.js";
import type { VisualPipelineConfig, VisualRepoInfo, AssetRecord } from "../../types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = resolve(__dirname, "..", "..", "cli.js");

function makeValidPng(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from("IHDR");
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const ihdrCrc = Buffer.alloc(4);
  const iendLen = Buffer.alloc(4);
  const iendType = Buffer.from("IEND");
  const iendCrc = Buffer.alloc(4);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, ihdrCrc, iendLen, iendType, iendCrc]);
}

function runCli(args: string[]): { stdout: string; stderr: string; exitCode: number } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      encoding: "utf-8",
      timeout: 30000,
    });
    return { stdout, stderr: "", exitCode: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; status?: number };
    return { stdout: e.stdout || "", stderr: e.stderr || "", exitCode: e.status ?? 1 };
  }
}

describe("visual split & holdout helpers", () => {
  it("classifies holdout and eval split names accurately", () => {
    assert.equal(normalizeSplitName("  Train "), "train");
    assert.equal(normalizeSplitName(""), null);
    assert.equal(normalizeSplitName(42), null);

    assert.equal(isHoldoutSplit("holdout"), true);
    assert.equal(isHoldoutSplit("sealed"), true);
    assert.equal(isHoldoutSplit("sealed_holdout"), true);
    assert.equal(isHoldoutSplit("holdout-v2"), true);
    assert.equal(isHoldoutSplit("sealed_eval"), true);
    assert.equal(isHoldoutSplit("train"), false);
    assert.equal(isHoldoutSplit(null), false);

    assert.equal(isEvalSplit("val"), true);
    assert.equal(isEvalSplit("validation"), true);
    assert.equal(isEvalSplit("test"), true);
    assert.equal(isEvalSplit("eval"), true);
    assert.equal(isEvalSplit("dev"), true);
    assert.equal(isEvalSplit("train"), false);
    assert.equal(isEvalSplit(undefined), false);

    assert.equal(isHoldoutAsset({ split: "train", holdout: true }), true);
    assert.equal(isHoldoutAsset({ split: "sealed", holdout: false }), true);
    assert.equal(isHoldoutAsset({ split: "train", holdout: false }), false);
    assert.equal(isEvalOrHoldoutAsset({ split: "val", holdout: false }), true);
    assert.equal(isEvalOrHoldoutAsset({ split: "train", holdout: false }), false);
  });

  it("infers splits from directory segments without misclassifying filenames like test.png", () => {
    assert.deepEqual(inferSplitFromPath("assets/approved/test.png"), { split: null, holdout: false });
    assert.deepEqual(inferSplitFromPath("assets/holdout/approved/a.png"), { split: "holdout", holdout: true });
    assert.deepEqual(inferSplitFromPath("assets/sealed/b.png"), { split: "sealed", holdout: true });
    assert.deepEqual(inferSplitFromPath("assets/val/approved/c.png"), { split: "val", holdout: false });
    assert.deepEqual(inferSplitFromPath("assets/train/approved/d.png"), { split: "train", holdout: false });
    assert.deepEqual(inferSplitFromPath(""), { split: null, holdout: false });
  });

  it("extracts split and holdout flags from top-level and nested record fields", () => {
    assert.deepEqual(extractSplitAndHoldoutFromRecord({ partition: "val" }), { split: "val", holdout: false });
    assert.deepEqual(extractSplitAndHoldoutFromRecord({ judgment: { split: "test" } }), { split: "test", holdout: false });
    assert.deepEqual(extractSplitAndHoldoutFromRecord({ metadata: { sealed: true } }), { split: null, holdout: true });
    assert.deepEqual(extractSplitAndHoldoutFromRecord({ is_holdout: true, split: "train" }), { split: "train", holdout: true });
    assert.deepEqual(extractSplitAndHoldoutFromRecord({ provenance: { partition: "holdout" } }), { split: "holdout", holdout: true });
  });

  it("filterRepoInfoBySplit throws HOLDOUT_ISOLATION on holdout target and filters path-only comparisons", () => {
    const repo: VisualRepoInfo = {
      path: "/tmp/mock",
      name: "mock",
      structureTier: "structured",
      assets: [
        {
          id: "tr1", asset_path: "assets/train/tr1.png", status: "approved", status_source: "record",
          lane: "character", faction: "keth", view: "front", tags: {}, must_have: [], must_not_have: [],
          canon_explanation: "Good", failure_modes: [], neighbors: [], canon_assertions: [],
          record_path: "records/tr1.json", metadata_confidence: 0.9, split: "train", holdout: false,
          image: { format: "png", width: 128, height: 128, bytes: 100, valid: true },
        },
        {
          id: "ho1", asset_path: "assets/holdout/ho1.png", status: "approved", status_source: "record",
          lane: "character", faction: "keth", view: "front", tags: {}, must_have: [], must_not_have: [],
          canon_explanation: "Sealed", failure_modes: [], neighbors: [], canon_assertions: [],
          record_path: "records/ho1.json", metadata_confidence: 0.9, split: null, holdout: true,
          image: { format: "png", width: 128, height: 128, bytes: 100, valid: true },
        },
      ],
      comparisons: [
        {
          id: "cmp_path_holdout", asset_a_id: "missing_a", asset_b_id: "missing_b",
          asset_a_path: "assets/train/tr1.png", asset_b_path: "assets/holdout/ho_path.png",
          chosen: "a", source: "human", reasoning: "Path holdout", criteria_scores: {},
          rubric_citations: [], reviewer: "human", reviewed_at: null,
        },
        {
          id: "cmp_path_val", asset_a_id: "missing_c", asset_b_id: "missing_d",
          asset_a_path: "assets/train/tr1.png", asset_b_path: "assets/val/val_path.png",
          chosen: "a", source: "human", reasoning: "Path val", criteria_scores: {},
          rubric_citations: [], reviewer: "human", reviewed_at: null,
        },
      ],
      canonDocs: [],
      rubricDocs: [],
      yield: {
        totalAssets: 2, assetsWithRecords: 2, assetsWithStatus: 2, assetsInComparisons: 0,
        assetsWithCanonLinks: 0, orphanAssets: 0, explicitComparisons: 2, syntheticComparisons: 0,
        recordCoverage: 1, comparisonCoverage: 0, wasteRate: 0,
      },
    };

    assert.throws(
      () => filterRepoInfoBySplit(repo, { split: "holdout" }),
      (err: unknown) => (err as { code?: string }).code === "HOLDOUT_ISOLATION",
    );

    const { filtered, isolation } = filterRepoInfoBySplit(repo);
    assert.equal(filtered.assets.length, 1);
    assert.equal(filtered.assets[0].id, "tr1");
    assert.equal(filtered.comparisons.length, 0);
    assert.equal(isolation.excludedHoldoutAssets, 1);
    assert.equal(isolation.excludedCrossSplitComparisons, 2);

    // Explicit split rejects mismatched path-only comparisons too
    const { filtered: valFiltered } = filterRepoInfoBySplit(repo, { split: "val" });
    assert.equal(valFiltered.comparisons.length, 0);
  });
});

describe("sdlab frozen export package ingestion + strict split/holdout isolation", () => {
  let rootDir: string;
  let exportDir: string;
  let outsideDir: string;
  let symlinksSupported = true;

  before(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "sdlab-export-test-"));
    exportDir = join(rootDir, "export-20270102-000000-abcd");
    outsideDir = join(rootDir, "outside-secret");

    await mkdir(join(exportDir, "images"), { recursive: true });
    await mkdir(join(exportDir, "blobs"), { recursive: true });
    await mkdir(join(exportDir, "splits"), { recursive: true });
    await mkdir(join(exportDir, "comparisons"), { recursive: true });
    await mkdir(join(exportDir, "canon"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const png = makeValidPng(128, 128);
    // Write real image blobs inside the export root
    await writeFile(join(exportDir, "blobs", "train_ok_1.png"), png);
    await writeFile(join(exportDir, "blobs", "train_rej_1.png"), png);
    // Copied images for val/test/holdout
    await writeFile(join(exportDir, "images", "val_ok_1.png"), png);
    await writeFile(join(exportDir, "images", "test_rej_1.png"), png);
    await writeFile(join(exportDir, "images", "holdout_ok_1.png"), png);
    // Outside secret file for escape test
    const secretFile = join(outsideDir, "secret.png");
    await writeFile(secretFile, png);

    // Create in-root symlinks for train_ok_1 and train_rej_1, plus an escaping symlink
    try {
      await symlink(join("..", "blobs", "train_ok_1.png"), join(exportDir, "images", "train_ok_1.png"));
      await symlink(join("..", "blobs", "train_rej_1.png"), join(exportDir, "images", "train_rej_1.png"));
      await symlink(secretFile, join(exportDir, "images", "escape_img.png"));
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === "EPERM") {
        symlinksSupported = false;
        // Fallback to regular files so the rest of the export/isolation suite still runs on restricted Windows
        await writeFile(join(exportDir, "images", "train_ok_1.png"), png);
        await writeFile(join(exportDir, "images", "train_rej_1.png"), png);
      } else {
        throw err;
      }
    }

    const metadataRows = [
      {
        id: "train_ok_1",
        asset_path: "assets/approved/train_ok_1.png",
        detected_lane: "character",
        detected_group: "keth",
        canon: {
          view: "front",
          must_have: ["sharp silhouette"],
          assertions: [{ rule_id: "R-01", verdict: "pass", reviewer: "human:director" }],
        },
        judgment: {
          status: "approved",
          explanation: "Clean keth train character.",
          confidence: 0.95,
          reviewer: "human:director",
        },
      },
      {
        id: "train_rej_1",
        asset_path: "assets/rejected/train_rej_1.png",
        detected_lane: "character",
        detected_group: "keth",
        canon: {
          view: "front",
          must_not_have: ["neon glow"],
        },
        judgment: {
          status: "rejected",
          explanation: "Off-palette neon glow.",
          failure_modes: ["palette_drift"],
          confidence: 0.9,
          reviewer: "human:director",
        },
      },
      {
        id: "val_ok_1",
        asset_path: "assets/approved/val_ok_1.png",
        detected_lane: "character",
        detected_group: "keth",
        judgment: {
          status: "approved",
          explanation: "Validation split exemplar.",
          confidence: 0.92,
        },
      },
      {
        id: "test_rej_1",
        asset_path: "assets/rejected/test_rej_1.png",
        detected_lane: "character",
        detected_group: "keth",
        judgment: {
          status: "rejected",
          explanation: "Test split negative exemplar.",
          failure_modes: ["blurry"],
          confidence: 0.9,
        },
      },
      {
        id: "holdout_ok_1",
        asset_path: "assets/approved/holdout_ok_1.png",
        detected_lane: "character",
        detected_group: "keth",
        holdout: true,
        judgment: {
          status: "approved",
          explanation: "Sealed holdout exemplar — must never leak.",
          confidence: 0.98,
        },
      },
      ...(symlinksSupported
        ? [
            {
              id: "escape_img",
              asset_path: "assets/approved/escape_img.png",
              detected_lane: "character",
              detected_group: "keth",
              judgment: { status: "approved", explanation: "Escaping symlink must be rejected." },
            },
          ]
        : []),
    ];

    await writeFile(
      join(exportDir, "metadata.jsonl"),
      metadataRows.map((r) => JSON.stringify(r)).join("\n") + "\n{malformed-json-line\n",
    );

    await writeFile(
      join(exportDir, "splits", "train.jsonl"),
      [
        JSON.stringify({ record_id: "train_ok_1" }),
        JSON.stringify({ record_id: "train_rej_1" }),
        ...(symlinksSupported ? [JSON.stringify({ record_id: "escape_img" })] : []),
      ].join("\n") + "\n",
    );
    await writeFile(
      join(exportDir, "splits", "val.jsonl"),
      JSON.stringify({ record_id: "val_ok_1" }) + "\n",
    );
    await writeFile(
      join(exportDir, "splits", "test.jsonl"),
      JSON.stringify({ record_id: "test_rej_1" }) + "\n",
    );
    await writeFile(
      join(exportDir, "splits", "holdout.jsonl"),
      JSON.stringify({ record_id: "holdout_ok_1" }) + "\n",
    );

    // Comparisons: one valid train-train, one cross-split train-val, one train-holdout
    await writeFile(
      join(exportDir, "comparisons", "cmp_train_ok.json"),
      JSON.stringify({
        id: "cmp_train_ok",
        asset_a: "train_ok_1",
        asset_b: "train_rej_1",
        chosen: "a",
        reasoning: "Train ok beats train rej cleanly.",
      }),
    );
    await writeFile(
      join(exportDir, "comparisons", "cmp_cross_val.json"),
      JSON.stringify({
        id: "cmp_cross_val",
        asset_a: "val_ok_1",
        asset_b: "train_rej_1",
        chosen: "a",
        reasoning: "Cross-split val vs train must be dropped.",
      }),
    );
    await writeFile(
      join(exportDir, "comparisons", "cmp_holdout.json"),
      JSON.stringify({
        id: "cmp_holdout",
        asset_a: "holdout_ok_1",
        asset_b: "train_rej_1",
        chosen: "a",
        reasoning: "Holdout comparison must be dropped.",
      }),
    );

    await writeFile(join(exportDir, "canon", "constitution.md"), "# Canon\nRule R-01: Sharp silhouette.\n");
    await writeFile(join(exportDir, "canon", "review-rubric.md"), "# Review Rubric\nCheck palette.\n");
  });

  after(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("scans sdlab export metadata.jsonl, resolves in-root symlinks, rejects escaping symlinks, and loads splits/*.jsonl", async () => {
    const info = await scanVisualRepo(exportDir);

    assert.equal(info.exportFormat, "sdlab_export");
    assert.equal(info.structureTier, "perfect");
    assert.deepEqual(info.splitsDetected, ["holdout", "test", "train", "val"]);
    assert.ok(info.assets.length >= 5);

    const trainOk = info.assets.find((a) => a.id === "train_ok_1");
    assert.ok(trainOk);
    assert.equal(trainOk.record_path, "metadata.jsonl");
    assert.equal(trainOk.asset_path, "images/train_ok_1.png");
    assert.equal(trainOk.lane, "character");
    assert.equal(trainOk.faction, "keth");
    assert.equal(trainOk.split, "train");
    assert.equal(trainOk.holdout, false);
    assert.equal(trainOk.image?.valid, true);
    assert.equal(trainOk.image?.width, 128);

    const valOk = info.assets.find((a) => a.id === "val_ok_1");
    assert.equal(valOk?.split, "val");
    assert.equal(valOk?.holdout, false);

    const holdoutOk = info.assets.find((a) => a.id === "holdout_ok_1");
    assert.equal(holdoutOk?.split, "holdout");
    assert.equal(holdoutOk?.holdout, true);

    if (symlinksSupported) {
      const escaped = info.assets.find((a) => a.id === "escape_img");
      assert.ok(escaped);
      // Escaping symlink must NOT resolve to a valid image
      assert.ok(!escaped.image?.valid, "Escaping symlink must not validate as a usable image");
    }
  });

  it("runVisualPipeline default mode isolates train only and never leaks val/test/holdout into JSONL or synthetic DPO pairs", async () => {
    const outDir = join(rootDir, "out-default");
    const config: VisualPipelineConfig = {
      repoPath: exportDir,
      repoName: "sdlab-frozen-test",
      outputDir: outDir,
      format: "visual_universal",
      extractors: ["asset_record", "comparison", "constitution"],
      generateSyntheticPairs: true,
      json: false,
      embed: false,
      allowIncomplete: false,
      copyImages: true,
      minResolution: 32,
      maxResolution: 4096,
    };

    const dry = await inspectVisualPipeline(config);
    const res = await runVisualPipeline(config);

    assert.equal(dry.totalTrainingUnits, res.totalTrainingUnits);
    assert.ok(res.totalTrainingUnits > 0, "Should emit non-zero units from sdlab export");
    assert.equal(res.splitIsolation?.activeSplit, "train");
    assert.equal(res.splitIsolation?.excludedHoldoutAssets, 1);
    assert.equal(res.splitIsolation?.excludedSplitAssets, 2);
    assert.equal(res.splitIsolation?.excludedCrossSplitComparisons, 2);
    assert.ok(res.warnings.some((w) => w.includes("holdout")));
    assert.ok(res.warnings.some((w) => w.includes("outside target split")));
    assert.ok(res.warnings.some((w) => w.includes("cross-split")));

    const jsonl = await readFile(res.outputPath, "utf-8");
    assert.ok(jsonl.includes("train_ok_1"));
    assert.ok(jsonl.includes("train_rej_1"));
    assert.equal(jsonl.includes("val_ok_1"), false, "val split leaked into training JSONL");
    assert.equal(jsonl.includes("test_rej_1"), false, "test split leaked into training JSONL");
    assert.equal(jsonl.includes("holdout_ok_1"), false, "sealed holdout leaked into training JSONL");
    assert.equal(jsonl.includes("cmp_cross_val"), false, "cross-split comparison leaked");
    assert.equal(jsonl.includes("cmp_holdout"), false, "holdout comparison leaked");

    const manifest = JSON.parse(await readFile(res.manifestPath!, "utf-8")) as Record<string, unknown>;
    const iso = manifest.split_isolation as Record<string, unknown>;
    assert.equal(iso.active_split, "train");
    assert.equal(iso.excluded_holdout_assets, 1);
    assert.equal(iso.excluded_split_assets, 2);
    assert.equal(iso.excluded_cross_split_comparisons, 2);

    // Copied images (including in-root symlinks) exist in output images/
    assert.ok(res.imageDir);
    const copiedTrain = await stat(join(res.imageDir!, "images", "train_ok_1.png"));
    assert.ok(copiedTrain.isFile());
  });

  it("runVisualPipeline with explicit --split val exports only val and suppresses synthetic DPO pairs", async () => {
    const outDir = join(rootDir, "out-val");
    const res = await runVisualPipeline({
      repoPath: exportDir,
      repoName: "sdlab-frozen-test",
      outputDir: outDir,
      format: "visual_universal",
      extractors: ["asset_record", "comparison"],
      generateSyntheticPairs: true,
      json: false,
      embed: false,
      allowIncomplete: false,
      copyImages: false,
      split: "val",
    });

    assert.equal(res.totalAssets, 1);
    assert.equal(res.splitIsolation?.activeSplit, "val");
    assert.equal(res.yield.syntheticComparisons, 0);
    const jsonl = await readFile(res.outputPath, "utf-8");
    assert.ok(jsonl.includes("val_ok_1"));
    assert.equal(jsonl.includes("train_ok_1"), false);
    assert.equal(jsonl.includes("holdout_ok_1"), false);
  });

  it("direct extractors enforce holdout and cross-split isolation even without runner filtering", async () => {
    const makeAsset = (id: string, status: AssetRecord["status"], split: string, holdout = false): AssetRecord => ({
      id,
      asset_path: `images/${id}.png`,
      status,
      status_source: "record",
      lane: "character",
      faction: "keth",
      view: "front",
      tags: {},
      must_have: ["clean silhouette"],
      must_not_have: [],
      canon_explanation: `Explanation for ${id}`,
      failure_modes: status === "rejected" ? ["noise"] : [],
      neighbors: [],
      canon_assertions: [{ rule_id: "R-01", verdict: "pass", reviewer: "human" }],
      record_path: "metadata.jsonl",
      metadata_confidence: 0.9,
      split,
      holdout,
      image: { format: "png", width: 128, height: 128, bytes: 200, valid: true },
    });

    const repo: VisualRepoInfo = {
      path: exportDir,
      name: "direct-isolation",
      structureTier: "perfect",
      assets: [
        makeAsset("t_app_1", "approved", "train"),
        makeAsset("t_app_2", "approved", "train"),
        makeAsset("t_rej_1", "rejected", "train"),
        makeAsset("v_app_1", "approved", "val"),
        makeAsset("v_rej_1", "rejected", "val"),
        makeAsset("h_app_1", "approved", "holdout", true),
        makeAsset("h_rej_1", "rejected", "holdout", true),
      ],
      comparisons: [
        {
          id: "c_cross", asset_a_id: "t_app_1", asset_b_id: "v_rej_1",
          asset_a_path: "images/t_app_1.png", asset_b_path: "images/v_rej_1.png",
          chosen: "a", source: "human", reasoning: "Cross split", criteria_scores: {},
          rubric_citations: [], reviewer: "human", reviewed_at: null,
        },
        {
          id: "c_hold", asset_a_id: "h_app_1", asset_b_id: "t_rej_1",
          asset_a_path: "images/h_app_1.png", asset_b_path: "images/t_rej_1.png",
          chosen: "a", source: "human", reasoning: "Holdout", criteria_scores: {},
          rubric_citations: [], reviewer: "human", reviewed_at: null,
        },
      ],
      canonDocs: [{ path: join(exportDir, "canon", "constitution.md"), relativePath: "canon/constitution.md", language: "markdown", size: 32 }],
      rubricDocs: [],
      yield: {
        totalAssets: 7, assetsWithRecords: 7, assetsWithStatus: 7, assetsInComparisons: 4,
        assetsWithCanonLinks: 7, orphanAssets: 0, explicitComparisons: 2, syntheticComparisons: 0,
        recordCoverage: 1, comparisonCoverage: 0.57, wasteRate: 0,
      },
    };

    const assetUnits = [...extractAssetRecords(repo, "sys")];
    assert.equal(assetUnits.some((u) => u.metadata.asset_id?.startsWith("h_")), false);

    const compUnits = [...extractComparisons(repo, "sys")];
    assert.equal(compUnits.length, 0, "Cross-split and holdout comparisons must be skipped");

    const synPairs = [...generateSyntheticPairs(repo, "sys")];
    assert.equal(synPairs.length, 1, "Only train rejected should pair with train approved");
    assert.equal(synPairs[0].comparison.asset_a_id, "t_app_1");
    assert.equal(synPairs[0].comparison.asset_b_id, "t_rej_1");

    const grounded = [];
    for await (const u of extractConstitutionLinked(repo, "sys")) grounded.push(u);
    assert.equal(grounded.some((u) => u.metadata.asset_id?.startsWith("h_")), false);

    const cohUnits = [...extractSetCoherence(repo, "sys")];
    // Only train has 3 assets; val has 2 and holdout is excluded — no cross-split mixing!
    assert.ok(cohUnits.length > 0);
    for (const u of cohUnits) {
      assert.equal(u.images.some((p) => p.includes("v_") || p.includes("h_")), false);
    }
  });

  it("visual CLI exposes --split and --exclude-splits, blocks --split holdout, and reports isolation", async () => {
    // --help and info document the flags
    const help = runCli(["--help"]);
    assert.equal(help.exitCode, 0);
    assert.ok(help.stdout.includes("--split"));
    assert.ok(help.stdout.includes("--exclude-splits"));

    const info = runCli(["info"]);
    assert.equal(info.exitCode, 0);
    assert.ok(info.stdout.includes("--split"));

    // Holdout split is refused with exit 1
    const blocked = runCli(["visual", "generate", "--split", "holdout", "--json", exportDir]);
    assert.equal(blocked.exitCode, 1);
    assert.ok(blocked.stderr.includes("HOLDOUT_ISOLATION"));

    // Empty --split is refused
    const emptySplit = runCli(["visual", "inspect", "--split=", exportDir]);
    assert.equal(emptySplit.exitCode, 1);

    // Text-mode inspect displays split isolation block
    const inspText = runCli(["visual", "inspect", exportDir]);
    assert.equal(inspText.exitCode, 0, inspText.stderr);
    assert.ok(inspText.stdout.includes("Split isolation:"));
    assert.ok(inspText.stdout.includes("holdouts excluded"));

    // Text-mode generate with --exclude-splits
    const outCli = join(rootDir, "out-cli");
    const genText = runCli([
      "visual", "generate",
      "--no-copy-images",
      "--exclude-splits", "val,test",
      "--output", outCli,
      exportDir,
    ]);
    assert.equal(genText.exitCode, 0, genText.stderr);
    assert.ok(genText.stdout.includes("Split isolation:"));

    // JSON generate with --split val
    const outCliVal = join(rootDir, "out-cli-val");
    const genVal = runCli([
      "visual", "generate", "--json", "--no-copy-images",
      "--split", "val",
      "--output", outCliVal,
      exportDir,
    ]);
    assert.equal(genVal.exitCode, 0, genVal.stderr);
    const parsed = JSON.parse(genVal.stdout);
    assert.equal(parsed.splitIsolation.activeSplit, "val");
    assert.equal(parsed.totalAssets, 1);
  });
});
