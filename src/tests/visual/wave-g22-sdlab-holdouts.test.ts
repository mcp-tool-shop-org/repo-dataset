import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { scanVisualRepo } from "../../visual/scanner.js";
import { runVisualPipeline } from "../../visual/runner.js";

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

describe("Wave G22 [0a762ea9] — sdlab parent-project symlinks, nested splits, and sealed-holdouts.json", () => {
  let rootDir: string;

  before(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "repo-dataset-g22-"));
  });

  after(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("isolates nested splits/<split_id>/{train,val,test}.jsonl and sealed-holdouts.json in a project root", async () => {
    const projectDir = join(rootDir, "sdlab-project");
    const outDir = join(rootDir, "sdlab-project-out");
    await mkdir(join(projectDir, "assets", "approved"), { recursive: true });
    await mkdir(join(projectDir, "records"), { recursive: true });
    await mkdir(join(projectDir, "splits", "split-20270102-01"), { recursive: true });
    await mkdir(join(projectDir, "splits", "split-20270102-02"), { recursive: true });

    const png = makeValidPng(128, 128);
    for (const id of ["tr_01", "val_01", "test_01", "sealed_01", "rec_only_sealed"]) {
      await writeFile(join(projectDir, "assets", "approved", `${id}.png`), png);
      await writeFile(
        join(projectDir, "records", `${id}.json`),
        JSON.stringify({
          id,
          asset_path: `assets/approved/${id}.png`,
          status: "approved",
          judgment: { status: "approved", explanation: `Curated explanation for ${id}.` },
        }),
      );
    }

    // Nested split folder #1 assigns val_01 to val and test_01 to test
    await writeFile(
      join(projectDir, "splits", "split-20270102-01", "train.jsonl"),
      JSON.stringify({ record_id: "tr_01" }) + "\n",
    );
    await writeFile(
      join(projectDir, "splits", "split-20270102-01", "val.jsonl"),
      JSON.stringify({ record_id: "val_01" }) + "\n",
    );
    await writeFile(
      join(projectDir, "splits", "split-20270102-01", "test.jsonl"),
      JSON.stringify({ record_id: "test_01" }) + "\n",
    );
    // Nested split folder #2 attempts to place val_01 back in train — monotonic guard must keep it in val
    await writeFile(
      join(projectDir, "splits", "split-20270102-02", "train.jsonl"),
      [JSON.stringify({ record_id: "tr_01" }), JSON.stringify({ record_id: "val_01" })].join("\n") + "\n",
    );

    // Root sealed-holdouts.json (sdlab object schema) marks sealed_01 and rec_only_sealed as sealed holdouts
    await writeFile(
      join(projectDir, "sealed-holdouts.json"),
      JSON.stringify({
        sealed_holdout_ids: ["sealed_01", { record_id: "rec_only_sealed" }],
      }),
    );

    const scanned = await scanVisualRepo(projectDir);
    assert.deepEqual(scanned.splitsDetected, ["holdout", "test", "train", "val"]);
    assert.equal(scanned.assets.find((a) => a.id === "tr_01")?.split, "train");
    assert.equal(scanned.assets.find((a) => a.id === "val_01")?.split, "val");
    assert.equal(scanned.assets.find((a) => a.id === "test_01")?.split, "test");
    assert.equal(scanned.assets.find((a) => a.id === "sealed_01")?.holdout, true);
    assert.equal(scanned.assets.find((a) => a.id === "rec_only_sealed")?.holdout, true);

    const res = await runVisualPipeline({
      repoPath: projectDir,
      repoName: "sdlab-project",
      outputDir: outDir,
      format: "visual_universal",
      extractors: ["asset_record"],
      generateSyntheticPairs: false,
      json: true,
      embed: false,
      allowIncomplete: false,
      copyImages: false,
    });

    assert.equal(res.totalAssets, 1);
    assert.equal(res.splitIsolation?.excludedHoldoutAssets, 2);
    assert.equal(res.splitIsolation?.excludedSplitAssets, 2);
    const jsonl = await readFile(res.outputPath, "utf-8");
    assert.ok(jsonl.includes("tr_01"));
    assert.equal(jsonl.includes("val_01"), false);
    assert.equal(jsonl.includes("test_01"), false);
    assert.equal(jsonl.includes("sealed_01"), false);
    assert.equal(jsonl.includes("rec_only_sealed"), false);
  });

  it("fails closed when sealed-holdouts.json is malformed or has an invalid schema", async () => {
    const badJsonDir = join(rootDir, "bad-holdout-json");
    await mkdir(badJsonDir, { recursive: true });
    await writeFile(join(badJsonDir, "sealed-holdouts.json"), "{not-valid-json");
    await assert.rejects(
      () => scanVisualRepo(badJsonDir),
      (err: unknown) => (err as { code?: string }).code === "HOLDOUT_ISOLATION",
    );

    const badSchemaDir = join(rootDir, "bad-holdout-schema");
    await mkdir(badSchemaDir, { recursive: true });
    await writeFile(join(badSchemaDir, "sealed-holdouts.json"), JSON.stringify({ unrelated: 123 }));
    await assert.rejects(
      () => scanVisualRepo(badSchemaDir),
      (err: unknown) => (err as { code?: string }).code === "HOLDOUT_ISOLATION",
    );
  });

  it("resolves default symlinked sdlab exports pointing to parent project assets while rejecting outside escapes", async () => {
    const projectDir = join(rootDir, "parent-sdlab-project");
    const exportDir = join(projectDir, "exports", "export-20270102-000001-aa11");
    const outsideDir = join(rootDir, "outside-forbidden");
    await mkdir(join(projectDir, "assets", "approved"), { recursive: true });
    await mkdir(join(exportDir, "images"), { recursive: true });
    await mkdir(join(exportDir, "splits"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const png = makeValidPng(128, 128);
    const parentImg = join(projectDir, "assets", "approved", "hero_01.png");
    const outsideImg = join(outsideDir, "secret.png");
    await writeFile(parentImg, png);
    await writeFile(outsideImg, png);
    await writeFile(join(projectDir, "project.json"), JSON.stringify({ name: "parent-sdlab-project" }));
    await writeFile(
      join(exportDir, "manifest.json"),
      JSON.stringify({
        created_by: "sdlab-export-v1",
        export_id: "export-20270102-000001-aa11",
        project: "parent-sdlab-project",
      }),
    );

    let symlinkCreated = true;
    try {
      const relToParent = relative(join(exportDir, "images"), parentImg);
      await symlink(relToParent, join(exportDir, "images", "hero_01.png"));
      await symlink(outsideImg, join(exportDir, "images", "escape_01.png"));
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") {
        symlinkCreated = false;
        await writeFile(join(exportDir, "images", "hero_01.png"), png);
      } else {
        throw err;
      }
    }

    const metaRows = [
      {
        id: "hero_01",
        asset_path: "assets/approved/hero_01.png",
        detected_lane: "character",
        judgment: { status: "approved", explanation: "Valid parent-project symlinked export unit." },
      },
      ...(symlinkCreated
        ? [
            {
              id: "escape_01",
              asset_path: "assets/approved/escape_01.png",
              detected_lane: "character",
              judgment: { status: "approved", explanation: "Must reject symlink escaping parent project." },
            },
          ]
        : []),
    ];
    await writeFile(
      join(exportDir, "metadata.jsonl"),
      metaRows.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    await writeFile(
      join(exportDir, "splits", "train.jsonl"),
      metaRows.map((r) => JSON.stringify({ record_id: r.id })).join("\n") + "\n",
    );

    const outDir = join(rootDir, "parent-sdlab-export-out");
    const res = await runVisualPipeline({
      repoPath: exportDir,
      repoName: "parent-sdlab-project",
      outputDir: outDir,
      format: "visual_universal",
      extractors: ["asset_record"],
      generateSyntheticPairs: false,
      json: true,
      embed: false,
      allowIncomplete: false,
      copyImages: true,
    });

    assert.ok(res.totalTrainingUnits >= 1, "Parent-project symlinked sdlab export unit must not be dropped");
    const jsonl = await readFile(res.outputPath, "utf-8");
    assert.ok(jsonl.includes("hero_01"));
    assert.equal(jsonl.includes("escape_01"), false, "Symlink escaping parent project must still be rejected");
  });

  it("supports top-level array sealed-holdouts.json inside splits/ and rejects symlinked sealed-holdouts.json", async () => {
    const arrDir = join(rootDir, "array-holdout-repo");
    await mkdir(join(arrDir, "assets", "approved"), { recursive: true });
    await mkdir(join(arrDir, "splits"), { recursive: true });
    await writeFile(join(arrDir, "assets", "approved", "a_hold.png"), makeValidPng(64, 64));
    await writeFile(join(arrDir, "splits", "sealed-holdouts.json"), JSON.stringify(["a_hold"]));

    const scanned = await scanVisualRepo(arrDir);
    assert.equal(scanned.assets.find((a) => a.id === "a_hold")?.holdout, true);
    assert.ok(scanned.splitsDetected?.includes("holdout"));

    const symDir = join(rootDir, "symlink-holdout-repo");
    const targetFile = join(rootDir, "target-holdouts.json");
    await mkdir(symDir, { recursive: true });
    await writeFile(targetFile, JSON.stringify(["x"]));
    try {
      await symlink(targetFile, join(symDir, "sealed-holdouts.json"));
      await assert.rejects(
        () => scanVisualRepo(symDir),
        (err: unknown) => (err as { code?: string }).code === "HOLDOUT_ISOLATION",
      );
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
    }
  });
});
