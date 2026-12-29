import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, readFile, rm, stat, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { runVisualPipeline, inspectVisualPipeline } from "../../visual/runner.js";
import type { VisualPipelineConfig } from "../../types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const VISUAL_FIXTURE = resolve(__dirname, "..", "..", "..", "src", "tests", "fixtures", "visual-corpus");
const PKG_VERSION = (JSON.parse(readFileSync(join(resolve(__dirname, "..", "..", ".."), "package.json"), "utf8")) as { version: string }).version;

/** Minimal valid PNG (width x height) with IHDR and IEND chunks. */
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

function makeVisualConfig(repoPath: string, overrides?: Partial<VisualPipelineConfig>): VisualPipelineConfig {
  return {
    repoPath,
    repoName: "test-visual-corpus",
    outputDir: join(repoPath, "output"),
    format: "visual_universal",
    extractors: ["asset_record", "comparison", "constitution"],
    generateSyntheticPairs: true,
    json: false,
    embed: false,
    allowIncomplete: true, // fixture stubs are tiny, won't validate as real images
    copyImages: false,
    minResolution: 0, // disable resolution filter for tiny test fixtures
    maxResolution: 99999,
    ...overrides,
  };
}

describe("runVisualPipeline", () => {
  let outDir: string;

  before(async () => {
    outDir = await mkdtemp(join(tmpdir(), "visual-runner-"));
  });

  after(async () => {
    await rm(outDir, { recursive: true, force: true });
  });

  it("creates output JSONL file", async () => {
    const config = makeVisualConfig(VISUAL_FIXTURE, { outputDir: join(outDir, "run1") });
    const result = await runVisualPipeline(config);
    const st = await stat(result.outputPath);
    assert.ok(st.isFile());
  });

  it("creates manifest", async () => {
    const config = makeVisualConfig(VISUAL_FIXTURE, { outputDir: join(outDir, "run2") });
    const result = await runVisualPipeline(config);
    assert.ok(result.manifestPath);
    const st = await stat(result.manifestPath!);
    assert.ok(st.isFile());
  });

  it("output JSONL: every line is valid JSON", async () => {
    const config = makeVisualConfig(VISUAL_FIXTURE, { outputDir: join(outDir, "run3") });
    const result = await runVisualPipeline(config);
    const content = await readFile(result.outputPath, "utf-8");
    const lines = content.trim().split("\n").filter((l) => l.trim());
    for (const line of lines) {
      assert.doesNotThrow(() => JSON.parse(line));
    }
  });

  it("manifest has correct fields", async () => {
    const config = makeVisualConfig(VISUAL_FIXTURE, { outputDir: join(outDir, "run4") });
    const result = await runVisualPipeline(config);
    const manifest = JSON.parse(await readFile(result.manifestPath!, "utf-8"));
    assert.equal(manifest.schema_version, "3");
    assert.equal(manifest.mode, "visual");
    assert.equal(manifest.stats.total_units, result.totalTrainingUnits);
  });

  it("result.structureTier is perfect for fixture", async () => {
    const config = makeVisualConfig(VISUAL_FIXTURE, { outputDir: join(outDir, "run5") });
    const result = await runVisualPipeline(config);
    assert.equal(result.structureTier, "perfect");
  });

  it("result.totalAssets is 6", async () => {
    const config = makeVisualConfig(VISUAL_FIXTURE, { outputDir: join(outDir, "run6") });
    const result = await runVisualPipeline(config);
    assert.equal(result.totalAssets, 6);
  });

  it("result.classificationPairs > 0", async () => {
    const config = makeVisualConfig(VISUAL_FIXTURE, { outputDir: join(outDir, "run7") });
    const result = await runVisualPipeline(config);
    assert.ok(result.classificationPairs > 0);
  });

  it("result.preferencePairs > 0", async () => {
    const config = makeVisualConfig(VISUAL_FIXTURE, { outputDir: join(outDir, "run8") });
    const result = await runVisualPipeline(config);
    assert.ok(result.preferencePairs > 0);
  });

  it("result.critiquePairs > 0", async () => {
    const config = makeVisualConfig(VISUAL_FIXTURE, { outputDir: join(outDir, "run9") });
    const result = await runVisualPipeline(config);
    assert.ok(result.critiquePairs > 0);
  });

  it("result.totalTrainingUnits > 0", async () => {
    const config = makeVisualConfig(VISUAL_FIXTURE, { outputDir: join(outDir, "run10") });
    const result = await runVisualPipeline(config);
    assert.ok(result.totalTrainingUnits > 0);
  });

  it("with generateSyntheticPairs=false", async () => {
    const config = makeVisualConfig(VISUAL_FIXTURE, { outputDir: join(outDir, "run11"), generateSyntheticPairs: false });
    const result = await runVisualPipeline(config);
    assert.equal(result.yield.syntheticComparisons, 0);
  });

  it("with generateSyntheticPairs=true", async () => {
    const config = makeVisualConfig(VISUAL_FIXTURE, { outputDir: join(outDir, "run12"), generateSyntheticPairs: true });
    const result = await runVisualPipeline(config);
    assert.ok(result.yield.syntheticComparisons > 0);
  });

  it("DPO format: only preference units written", async () => {
    const config = makeVisualConfig(VISUAL_FIXTURE, { outputDir: join(outDir, "run-dpo"), format: "visual_dpo" });
    const result = await runVisualPipeline(config);
    const content = await readFile(result.outputPath, "utf-8");
    const lines = content.trim().split("\n").filter((l) => l.trim());
    for (const line of lines) {
      const parsed = JSON.parse(line);
      assert.ok(parsed.chosen, "DPO lines should have chosen");
      assert.ok(parsed.rejected, "DPO lines should have rejected");
    }
  });

  it("KTO format: only classify units written", async () => {
    const config = makeVisualConfig(VISUAL_FIXTURE, { outputDir: join(outDir, "run-kto"), format: "visual_kto" });
    const result = await runVisualPipeline(config);
    const content = await readFile(result.outputPath, "utf-8");
    const lines = content.trim().split("\n").filter((l) => l.trim());
    for (const line of lines) {
      const parsed = JSON.parse(line);
      assert.ok(parsed.label !== undefined, "KTO lines should have label");
    }
  });

  it("creates output directory if missing", async () => {
    const nested = join(outDir, "deep", "nested", "dir");
    const config = makeVisualConfig(VISUAL_FIXTURE, { outputDir: nested });
    await runVisualPipeline(config);
    const st = await stat(nested);
    assert.ok(st.isDirectory());
  });
});

describe("inspectVisualPipeline", () => {
  it("does NOT write files", async () => {
    const outDir = join(tmpdir(), "visual-inspect-" + Date.now());
    const config = makeVisualConfig(VISUAL_FIXTURE, { outputDir: outDir });
    await inspectVisualPipeline(config);
    try {
      await stat(outDir);
      assert.fail("inspect should not create output dir");
    } catch (err: unknown) {
      assert.equal((err as NodeJS.ErrnoException).code, "ENOENT");
    }
  });

  it("returns same stats shape as run", async () => {
    const config = makeVisualConfig(VISUAL_FIXTURE);
    const result = await inspectVisualPipeline(config);
    assert.ok(typeof result.totalTrainingUnits === "number");
    assert.ok(typeof result.classificationPairs === "number");
    assert.ok(typeof result.preferencePairs === "number");
    assert.ok(typeof result.critiquePairs === "number");
    assert.ok(result.totalTrainingUnits > 0);
  });

  it("trainability is set", async () => {
    const config = makeVisualConfig(VISUAL_FIXTURE);
    const result = await inspectVisualPipeline(config);
    assert.ok(["good", "marginal", "insufficient"].includes(result.trainability));
  });

  it("matches runVisualPipeline counts exactly under overlapping filters and never goes negative", async () => {
    const repoDir = await mkdtemp(join(tmpdir(), "visual-parity-repo-"));
    const outDir = await mkdtemp(join(tmpdir(), "visual-parity-out-"));
    try {
      await mkdir(join(repoDir, "assets", "approved"), { recursive: true });
      await mkdir(join(repoDir, "assets", "rejected"), { recursive: true });
      await mkdir(join(repoDir, "records"), { recursive: true });
      await writeFile(join(repoDir, "assets", "approved", "big.png"), makeValidPng(128, 128));
      await writeFile(join(repoDir, "assets", "approved", "small.png"), makeValidPng(16, 16));
      await writeFile(join(repoDir, "assets", "rejected", "tiny.png"), makeValidPng(16, 16));
      await writeFile(join(repoDir, "records", "big.json"), JSON.stringify({
        id: "big", asset_path: "assets/approved/big.png", status: "approved", canon_explanation: "Clean.",
      }));
      await writeFile(join(repoDir, "records", "small.json"), JSON.stringify({
        id: "small", asset_path: "assets/approved/small.png", status: "approved",
      }));
      await writeFile(join(repoDir, "records", "tiny.json"), JSON.stringify({
        id: "tiny", asset_path: "assets/rejected/tiny.png", status: "rejected",
      }));

      const config = {
        ...makeVisualConfig(repoDir, {
          outputDir: outDir,
          allowIncomplete: false,
          minQuality: 0.99,
          minResolution: 64,
          maxResolution: 512,
          maxPerTask: 1,
        }),
        seed: 7,
      };

      const dry = await inspectVisualPipeline(config);
      const real = await runVisualPipeline(config);

      assert.equal(dry.totalTrainingUnits, real.totalTrainingUnits);
      assert.ok(dry.totalTrainingUnits >= 0);
      assert.equal(dry.classificationPairs, real.classificationPairs);
      assert.equal(dry.preferencePairs, real.preferencePairs);
      assert.equal(dry.critiquePairs, real.critiquePairs);
      assert.equal(dry.droppedIncomplete, real.droppedIncomplete);
      assert.equal(dry.triangleCompletionRate, real.triangleCompletionRate);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
      await rm(outDir, { recursive: true, force: true });
    }
  });

  it("uses deterministic seeded balancing and writes clean manifest metadata", async () => {
    const out1 = await mkdtemp(join(tmpdir(), "visual-seed-1-"));
    const out2 = await mkdtemp(join(tmpdir(), "visual-seed-2-"));
    try {
      const cfg1 = { ...makeVisualConfig(VISUAL_FIXTURE, { outputDir: out1, maxPerTask: 2 }), seed: 123 };
      const cfg2 = { ...makeVisualConfig(VISUAL_FIXTURE, { outputDir: out2, maxPerTask: 2 }), seed: 123 };

      const r1 = await runVisualPipeline(cfg1);
      const r2 = await runVisualPipeline(cfg2);

      const content1 = await readFile(r1.outputPath, "utf-8");
      const content2 = await readFile(r2.outputPath, "utf-8");
      const ids1 = content1.trim().split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { id: string }).id);
      const ids2 = content2.trim().split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { id: string }).id);
      assert.deepEqual(ids1, ids2);

      const manifest = JSON.parse(await readFile(r1.manifestPath!, "utf-8")) as Record<string, unknown>;
      assert.equal(manifest.tool_version, PKG_VERSION);
      const expectedSha = createHash("sha256").update(content1).digest("hex");
      assert.equal(manifest.dataset_sha256, expectedSha);
      const sourceRepo = manifest.source_repo as Record<string, unknown>;
      assert.equal(sourceRepo.name, "test-visual-corpus");
      assert.ok("commit_sha" in sourceRepo);
      assert.equal("path" in sourceRepo, false, "manifest must not leak local repoPath");
      assert.equal(manifest.seed, 123);
    } finally {
      await rm(out1, { recursive: true, force: true });
      await rm(out2, { recursive: true, force: true });
    }
  });
});
