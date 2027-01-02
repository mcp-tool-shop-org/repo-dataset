import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { scanVisualRepo, isInsideRepo } from "../../visual/scanner.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const VISUAL_FIXTURE = resolve(__dirname, "..", "..", "..", "src", "tests", "fixtures", "visual-corpus");

describe("scanVisualRepo — fixture", () => {
  it("finds all image assets", async () => {
    const info = await scanVisualRepo(VISUAL_FIXTURE);
    assert.equal(info.assets.length, 6);
  });

  it("detects PNG files", async () => {
    const info = await scanVisualRepo(VISUAL_FIXTURE);
    for (const asset of info.assets) {
      assert.ok(asset.asset_path.endsWith(".png"), `${asset.id} should be PNG`);
    }
  });

  it("infers status from folder name", async () => {
    const info = await scanVisualRepo(VISUAL_FIXTURE);
    const approved = info.assets.filter((a) => a.status === "approved");
    const rejected = info.assets.filter((a) => a.status === "rejected");
    const borderline = info.assets.filter((a) => a.status === "borderline");
    assert.ok(approved.length >= 2, "Should have approved assets");
    assert.ok(rejected.length >= 1, "Should have rejected assets");
    assert.ok(borderline.length >= 1, "Should have borderline assets");
  });

  it("sets status_source to folder for folder-inferred", async () => {
    const info = await scanVisualRepo(VISUAL_FIXTURE);
    const priest = info.assets.find((a) => a.id === "keth_priest_front_01");
    assert.ok(priest);
    assert.equal(priest.status_source, "folder");
  });

  it("infers view from filename", async () => {
    const info = await scanVisualRepo(VISUAL_FIXTURE);
    const front = info.assets.find((a) => a.id === "keth_soldier_front_01");
    assert.ok(front);
    assert.equal(front.view, "front");
    const side = info.assets.find((a) => a.id === "keth_soldier_side_01");
    assert.ok(side);
    assert.equal(side.view, "side");
    const back = info.assets.find((a) => a.id === "keth_scout_back_01");
    assert.ok(back);
    assert.equal(back.view, "back");
  });

  it("loads record JSONs and sets record_path", async () => {
    const info = await scanVisualRepo(VISUAL_FIXTURE);
    const withRecords = info.assets.filter((a) => a.record_path !== null);
    assert.equal(withRecords.length, 2, "Two assets should have records");
  });

  it("merges record data into asset", async () => {
    const info = await scanVisualRepo(VISUAL_FIXTURE);
    const soldier = info.assets.find((a) => a.id === "keth_soldier_front_01");
    assert.ok(soldier);
    assert.equal(soldier.faction, "keth_communion");
    assert.ok(Object.keys(soldier.tags).length > 0, "Tags should be populated from record");
  });

  it("record overrides folder status", async () => {
    const info = await scanVisualRepo(VISUAL_FIXTURE);
    const rej = info.assets.find((a) => a.id === "keth_soldier_front_02");
    assert.ok(rej);
    assert.equal(rej.status, "rejected");
    assert.equal(rej.status_source, "record");
  });

  it("loads comparisons", async () => {
    const info = await scanVisualRepo(VISUAL_FIXTURE);
    assert.equal(info.comparisons.length, 1);
  });

  it("comparison has correct chosen", async () => {
    const info = await scanVisualRepo(VISUAL_FIXTURE);
    assert.equal(info.comparisons[0].chosen, "a");
  });

  it("comparison has reasoning", async () => {
    const info = await scanVisualRepo(VISUAL_FIXTURE);
    assert.ok(info.comparisons[0].reasoning, "Should have reasoning text");
  });

  it("finds canon docs", async () => {
    const info = await scanVisualRepo(VISUAL_FIXTURE);
    assert.ok(info.canonDocs.length >= 1);
  });

  it("finds rubric docs", async () => {
    const info = await scanVisualRepo(VISUAL_FIXTURE);
    assert.ok(info.rubricDocs.length >= 1);
  });

  it("detects structure tier perfect", async () => {
    const info = await scanVisualRepo(VISUAL_FIXTURE);
    assert.equal(info.structureTier, "perfect");
  });

  it("computes yield correctly", async () => {
    const info = await scanVisualRepo(VISUAL_FIXTURE);
    assert.equal(info.yield.totalAssets, 6);
    assert.equal(info.yield.assetsWithRecords, 2);
  });

  it("record coverage is correct", async () => {
    const info = await scanVisualRepo(VISUAL_FIXTURE);
    assert.ok(Math.abs(info.yield.recordCoverage - 2 / 6) < 0.01);
  });

  it("skips non-image files as assets", async () => {
    const info = await scanVisualRepo(VISUAL_FIXTURE);
    const jsonAssets = info.assets.filter((a) => a.asset_path.endsWith(".json"));
    assert.equal(jsonAssets.length, 0, "JSON files should not be assets");
  });

  it("asset id is filename without extension", async () => {
    const info = await scanVisualRepo(VISUAL_FIXTURE);
    const soldier = info.assets.find((a) => a.id === "keth_soldier_front_01");
    assert.ok(soldier, "ID should be filename without .png");
  });

  it("metadata_confidence higher for record-backed", async () => {
    const info = await scanVisualRepo(VISUAL_FIXTURE);
    const withRecord = info.assets.find((a) => a.record_path !== null);
    const withoutRecord = info.assets.find((a) => a.record_path === null);
    assert.ok(withRecord && withoutRecord);
    assert.ok(withRecord.metadata_confidence >= 0.8);
    assert.ok(withoutRecord.metadata_confidence <= 0.6);
  });
});

describe("scanVisualRepo — edge cases", () => {
  it("empty repo (no assets)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "visual-empty-"));
    const info = await scanVisualRepo(dir);
    assert.equal(info.assets.length, 0);
    assert.equal(info.structureTier, "messy");
    await rm(dir, { recursive: true, force: true });
  });

  it("structure partial when only status folders", async () => {
    const dir = await mkdtemp(join(tmpdir(), "visual-partial-"));
    await mkdir(join(dir, "assets", "approved"), { recursive: true });
    await writeFile(join(dir, "assets", "approved", "test.png"), Buffer.from([0x89, 0x50]));
    const info = await scanVisualRepo(dir);
    assert.equal(info.structureTier, "partial");
    await rm(dir, { recursive: true, force: true });
  });

  it("malformed JSON in records is skipped", async () => {
    const dir = await mkdtemp(join(tmpdir(), "visual-badjson-"));
    await mkdir(join(dir, "assets", "approved"), { recursive: true });
    await mkdir(join(dir, "records"), { recursive: true });
    await writeFile(join(dir, "assets", "approved", "test.png"), Buffer.from([0x89]));
    await writeFile(join(dir, "records", "test.json"), "not valid json!!!");
    const info = await scanVisualRepo(dir);
    assert.equal(info.assets.length, 1, "Asset should still be found");
    assert.equal(info.assets[0].record_path, null, "Malformed record not merged");
    await rm(dir, { recursive: true, force: true });
  });

  it("malformed comparison JSON is skipped", async () => {
    const dir = await mkdtemp(join(tmpdir(), "visual-badcmp-"));
    await mkdir(join(dir, "comparisons"), { recursive: true });
    await writeFile(join(dir, "comparisons", "bad.json"), "{{{");
    const info = await scanVisualRepo(dir);
    assert.equal(info.comparisons.length, 0);
    await rm(dir, { recursive: true, force: true });
  });

  it("T-FT001: path traversal in record asset_path is sanitized", async () => {
    const dir = await mkdtemp(join(tmpdir(), "visual-traversal-"));
    await mkdir(join(dir, "records"), { recursive: true });
    await mkdir(join(dir, "assets", "approved"), { recursive: true });
    // Real tiny PNG (1x1 pixel)
    const pngHeader = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    await writeFile(join(dir, "assets", "approved", "legit.png"), pngHeader);
    // Record with path traversal attempt
    await writeFile(
      join(dir, "records", "evil.json"),
      JSON.stringify({ id: "evil", asset_path: "../../etc/passwd", status: "approved" })
    );
    const info = await scanVisualRepo(dir);
    const evil = info.assets.find((a) => a.id === "evil");
    assert.ok(evil, "Record-only asset should still be created");
    assert.ok(
      !evil.asset_path.includes(".."),
      `asset_path should not contain '..', got: ${evil.asset_path}`
    );
    await rm(dir, { recursive: true, force: true });
  });

  it("T-FT002: symlinks inside repo are skipped", async () => {
    const { symlink, lstat } = await import("node:fs/promises");
    const dir = await mkdtemp(join(tmpdir(), "visual-symlink-"));
    await mkdir(join(dir, "assets", "approved"), { recursive: true });
    const pngHeader = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    const realFile = join(dir, "assets", "approved", "real.png");
    await writeFile(realFile, pngHeader);
    const linkPath = join(dir, "assets", "approved", "linked.png");
    try {
      await symlink(realFile, linkPath);
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === "EPERM") {
        // Windows without admin — skip test gracefully
        await rm(dir, { recursive: true, force: true });
        return;
      }
      throw err;
    }
    // Verify the symlink exists
    const linkStat = await lstat(linkPath);
    assert.ok(linkStat.isSymbolicLink(), "Should have created a symlink");
    const info = await scanVisualRepo(dir);
    const linkedAsset = info.assets.find((a) => a.id === "linked");
    assert.equal(linkedAsset, undefined, "Symlinked file should NOT appear in scanned assets");
    const realAsset = info.assets.find((a) => a.id === "real");
    assert.ok(realAsset, "Real file should still be scanned");
    await rm(dir, { recursive: true, force: true });
  });

  it("loads style-dataset-lab nested records and recursive canon/ docs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "visual-sdl-"));
    try {
      await mkdir(join(dir, "assets", "borderline"), { recursive: true });
      await mkdir(join(dir, "records"), { recursive: true });
      await mkdir(join(dir, "canon", "sub"), { recursive: true });
      await mkdir(join(dir, "exports"), { recursive: true });
      await mkdir(join(dir, "dataset-output"), { recursive: true });

      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      await writeFile(join(dir, "assets", "borderline", "raider_01.png"), png);
      await writeFile(join(dir, "exports", "copied_out.png"), png);
      await writeFile(join(dir, "dataset-output", "self_ingested.png"), png);
      await writeFile(join(dir, "canon", "constitution.md"), "# Style Constitution\n");
      await writeFile(join(dir, "canon", "sub", "review-rubric.md"), "# Review Rubric\n");
      await writeFile(
        join(dir, "records", "raider_01.json"),
        JSON.stringify({
          id: "raider_01",
          asset_path: "assets/borderline/raider_01.png",
          identity: { faction: "iron_corsairs" },
          canon: {
            lane: "character",
            view: "front_34",
            tags: { silhouette: ["broad coat"] },
            must_have: ["weathered brass"],
            assertions: [
              {
                rule_id: "R-01",
                category: "silhouette",
                verdict: "partial",
                score: 0.6,
                rationale: "Coat reads well, hat slightly narrow",
              },
            ],
          },
          judgment: {
            status: "borderline",
            explanation: "Close to canon bar.",
            failure_modes: ["hat_narrow"],
            confidence: 0.85,
            reviewer: "human:director",
          },
        }),
      );

      const info = await scanVisualRepo(dir);
      // exports/ and dataset-output/ must never be self-ingested
      assert.equal(info.assets.length, 1);
      assert.equal(info.assets[0].id, "raider_01");
      assert.equal(info.assets[0].status, "borderline");
      assert.equal(info.assets[0].status_source, "record");
      assert.equal(info.assets[0].faction, "iron_corsairs");
      assert.equal(info.assets[0].lane, "character");
      assert.equal(info.assets[0].view, "front_34");
      assert.equal(info.assets[0].canon_explanation, "Close to canon bar.");
      assert.deepEqual(info.assets[0].failure_modes, ["hat_narrow"]);
      assert.deepEqual(info.assets[0].must_have, ["weathered brass"]);
      assert.equal(info.assets[0].metadata_confidence, 0.85);

      const assertion = info.assets[0].canon_assertions[0] as unknown as Record<string, unknown>;
      assert.equal(assertion.rule_id, "R-01");
      assert.equal(assertion.category, "silhouette");
      assert.equal(assertion.verdict, "partial");
      assert.equal(assertion.score, 0.6);
      assert.equal(assertion.rationale, "Coat reads well, hat slightly narrow");
      assert.equal(assertion.reviewer, "human:director");

      // Recursive canon/ markdown scanning
      assert.equal(info.canonDocs.length, 1);
      assert.equal(info.rubricDocs.length, 1);
      assert.ok(info.canonDocs[0].relativePath.endsWith("canon/constitution.md"));
      assert.ok(info.rubricDocs[0].relativePath.endsWith("canon/sub/review-rubric.md"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sorts scanned assets, records, comparisons, and docs deterministically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "visual-sort-"));
    try {
      await mkdir(join(dir, "assets", "approved"), { recursive: true });
      await mkdir(join(dir, "records"), { recursive: true });
      await mkdir(join(dir, "comparisons"), { recursive: true });
      await mkdir(join(dir, "docs"), { recursive: true });
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      for (const name of ["z.png", "a.png", "m.png"]) {
        await writeFile(join(dir, "assets", "approved", name), png);
      }
      for (const id of ["c2", "c1"]) {
        await writeFile(join(dir, "comparisons", `${id}.json`), JSON.stringify({ id, asset_a: "a", asset_b: "z", chosen: "a" }));
      }
      for (const name of ["zeta.md", "alpha.md"]) {
        await writeFile(join(dir, "docs", name), `# ${name}\n`);
      }

      const info = await scanVisualRepo(dir, { validateImages: false });
      assert.deepEqual(info.assets.map((a) => a.id), ["a", "m", "z"]);
      assert.deepEqual(info.comparisons.map((c) => c.id), ["c1", "c2"]);
      assert.deepEqual(info.canonDocs.map((d) => d.relativePath), ["docs/alpha.md", "docs/zeta.md"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("isInsideRepo rejects symlinks pointing outside the repo", async () => {
    const { symlink } = await import("node:fs/promises");
    const repo = await mkdtemp(join(tmpdir(), "visual-root-"));
    const outside = await mkdtemp(join(tmpdir(), "visual-out-"));
    try {
      const secretFile = join(outside, "secret.png");
      await writeFile(secretFile, Buffer.from("secret"));
      const linkPath = join(repo, "escape.png");
      try {
        await symlink(secretFile, linkPath);
      } catch (err: unknown) {
        const e = err as NodeJS.ErrnoException;
        if (e.code === "EPERM") return;
        throw err;
      }
      assert.equal(isInsideRepo(repo, "escape.png"), false);
      assert.equal(isInsideRepo(repo, "assets/approved/future.png"), true);
      assert.equal(isInsideRepo(repo, "../outside/secret.png"), false);
    } finally {
      await rm(repo, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("discovers JSON constitution and rubric files in root and canon/ folders", async () => {
    const dir = await mkdtemp(join(tmpdir(), "visual-json-canon-"));
    try {
      await mkdir(join(dir, "canon"), { recursive: true });
      await writeFile(
        join(dir, "constitution.json"),
        JSON.stringify({ id: "style.v1", rules: [{ id: "R-01", text: "Crisp silhouettes" }] }),
      );
      await writeFile(
        join(dir, "rubric.json"),
        JSON.stringify({ criteria: ["silhouette", "palette"] }),
      );
      await writeFile(
        join(dir, "canon", "lane-constitution.json"),
        JSON.stringify({ lane: "heroes" }),
      );
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({ name: "unrelated" }),
      );

      const info = await scanVisualRepo(dir, { validateImages: false });
      assert.deepEqual(
        info.canonDocs.map((d) => ({ rel: d.relativePath, lang: d.language })),
        [
          { rel: "canon/lane-constitution.json", lang: "json" },
          { rel: "constitution.json", lang: "json" },
        ],
      );
      assert.deepEqual(
        info.rubricDocs.map((d) => ({ rel: d.relativePath, lang: d.language })),
        [{ rel: "rubric.json", lang: "json" }],
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
