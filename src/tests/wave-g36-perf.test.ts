import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Deduplicator } from "../pipeline/dedup.js";
import { buildSourceFileIndex, matchImportsToSources, parseImportsFromContent } from "../extractors/imports.js";
import { TestExtractor } from "../extractors/tests.js";
import { CommitExtractor } from "../extractors/commits.js";
import { gitDiffBatch } from "../discovery/git.js";
import { scanRepo } from "../discovery/scanner.js";
import { generateSyntheticPairs } from "../visual/extractors.js";
import type { ExtractedPair, FileEntry, PipelineConfig, VisualRepoInfo, AssetRecord } from "../types.js";

function makePair(id: string, text: string): ExtractedPair {
  return {
    instruction: "Explain this snippet",
    input: text,
    output: "Explanation for " + text.slice(0, 20),
    metadata: {
      id,
      source: "code",
      repo_name: "test/repo",
      file: null,
      language: "typescript",
      commit_sha: null,
      line_start: null,
      line_end: null,
      extractor_type: "code:function",
      extractor_version: "0.2.0",
      extracted_at: "2027-01-01T00:00:00.000Z",
      tokens: 20,
      char_count: text.length,
      has_docstring: false,
      has_tests: false,
      complexity: "low",
      quality_score: 0.7,
      signal_type: "explanation",
    },
  };
}

describe("Wave G36 performance & indexing regressions", () => {
  it("Deduplicator detects exact and near-duplicates with single-pass shingle hashing", () => {
    const dedup = new Deduplicator(0.7);
    const baseText =
      "export function computeMaritimeMargin(buyPrice: number, sellPrice: number, quantity: number): number { return (sellPrice - buyPrice) * quantity; }";
    const nearText =
      "export function computeMaritimeMargin(buyPrice: number, sellPrice: number, quantity: number): number { return (sellPrice - buyPrice) * quantity + 0; }";
    const distinctText =
      "SELECT session_id, ordinal, role FROM turns WHERE session_id = ? ORDER BY ordinal LIMIT 20";

    assert.equal(dedup.isDuplicate(makePair("p1", baseText)), false);
    assert.equal(dedup.isDuplicate(makePair("p1", baseText)), true);
    assert.equal(dedup.isDuplicate(makePair("p2", nearText)), true);
    assert.equal(dedup.isDuplicate(makePair("p3", distinctText)), false);
    assert.deepEqual(dedup.getStats(), { exact: 1, near: 1 });
  });

  it("TestExtractor and indexed import matching resolve source files via O(1) index", async () => {
    const dir = await mkdtemp(join(tmpdir(), "g36-test-ext-"));
    try {
      await mkdir(join(dir, "src"), { recursive: true });
      await mkdir(join(dir, "tests"), { recursive: true });
      const srcPath = join(dir, "src", "math.ts");
      const testPath = join(dir, "tests", "math.test.ts");
      const srcCode = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
      const testCode =
        'import { add } from "../src/math.js";\nassert.equal(add(1, 2), 3);\nassert.equal(add(2, 3), 5);\nassert.equal(add(0, 0), 0);\n';
      await writeFile(srcPath, srcCode, "utf-8");
      await writeFile(testPath, testCode, "utf-8");

      const sourceFiles: FileEntry[] = [
        { path: srcPath, relativePath: "src/math.ts", language: "typescript", size: srcCode.length },
      ];
      const idx = buildSourceFileIndex(sourceFiles);
      const imps = parseImportsFromContent(testCode, testPath, "typescript", dir);
      const matched = matchImportsToSources(imps, sourceFiles, idx);
      assert.equal(matched.length, 1);
      assert.equal(matched[0].relativePath, "src/math.ts");

      const info = await scanRepo(dir, [], []);
      const config: PipelineConfig = {
        repoPath: dir,
        repoName: "test/math",
        outputDir: join(dir, "out"),
        format: "alpaca",
        extractors: ["tests"],
        maxTokens: 2048,
        minTokens: 5,
        maxCommits: 10,
        include: [],
        exclude: [],
        pipeToBackpropagate: false,
        json: false,
        balance: null,
        fimRate: 0.5,
        fimSpmRate: 0.5,
        globalMaxPairs: 100,
      };
      const ext = new TestExtractor();
      const pairs: ExtractedPair[] = [];
      for await (const p of ext.extract({ repoPath: dir, repoName: "test/math", repoInfo: info, config, headSha: null })) {
        pairs.push(p);
      }
      assert.ok(pairs.length >= 1);
      assert.equal(pairs[0].metadata.source, "tests");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("gitDiffBatch fetches multiple commit diffs in one batched git show call", async () => {
    const dir = await mkdtemp(join(tmpdir(), "g36-git-batch-"));
    try {
      const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf-8", stdio: "pipe" }).trim();
      git(["init"]);
      await writeFile(join(dir, "a.ts"), "export const alpha = 1;\n", "utf-8");
      git(["add", "-A"]);
      git(["-c", "user.email=t@t.invalid", "-c", "user.name=T", "commit", "-m", "Add alpha constant module for testing"]);
      const sha1 = git(["rev-parse", "HEAD"]);

      await writeFile(join(dir, "b.ts"), "export const beta = 2;\n", "utf-8");
      git(["add", "-A"]);
      git(["-c", "user.email=t@t.invalid", "-c", "user.name=T", "commit", "-m", "Add beta constant module for testing"]);
      const sha2 = git(["rev-parse", "HEAD"]);

      const diffs = await gitDiffBatch(dir, [sha1, sha2, "-invalid"]);
      assert.equal(diffs.size, 2);
      assert.ok((diffs.get(sha1) ?? "").includes("export const alpha = 1;"));
      assert.ok((diffs.get(sha2) ?? "").includes("export const beta = 2;"));

      const info = await scanRepo(dir, [], []);
      const config: PipelineConfig = {
        repoPath: dir,
        repoName: "test/commits",
        outputDir: join(dir, "out"),
        format: "alpaca",
        extractors: ["commits"],
        maxTokens: 2048,
        minTokens: 5,
        maxCommits: 10,
        include: [],
        exclude: [],
        pipeToBackpropagate: false,
        json: false,
        balance: null,
        fimRate: 0.5,
        fimSpmRate: 0.5,
        globalMaxPairs: 100,
      };
      const ext = new CommitExtractor();
      const pairs: ExtractedPair[] = [];
      for await (const p of ext.extract({ repoPath: dir, repoName: "test/commits", repoInfo: info, config, headSha: sha2 })) {
        pairs.push(p);
      }
      assert.ok(pairs.some((p) => p.metadata.commit_sha === sha1));
      assert.ok(pairs.some((p) => p.metadata.commit_sha === sha2));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("generateSyntheticPairs matches nearest approved asset in O(1) with exact tie-breaking", () => {
    const mkAsset = (
      id: string,
      status: "approved" | "rejected",
      faction: string | null,
      lane: string | null,
      view: string | null,
      split = "train"
    ): AssetRecord => ({
      id,
      asset_path: `/tmp/${id}.png`,
      status,
      status_source: "record",
      faction,
      lane,
      view,
      split,
      tags: {},
      must_have: [],
      must_not_have: [],
      failure_modes: [],
      neighbors: [],
      canon_assertions: [],
      scores: {},
      canon_explanation: null,
      record_path: `/tmp/${id}.json`,
      metadata_confidence: 1.0,
    });

    // app_lv (score 3: lane+view, index 0) appears BEFORE app_f (score 3: faction, index 1) -> tie-break picks index 0.
    // app_flv (score 6: faction+lane+view) wins over lower scores.
    const repoInfo: VisualRepoInfo = {
      path: "/tmp",
      name: "test-visual",
      structureTier: "perfect",
      assets: [
        mkAsset("app_lv", "approved", "other", "portrait", "front"),
        mkAsset("app_f", "approved", "keth", "prop", "side"),
        mkAsset("app_flv", "approved", "veshan", "portrait", "front"),
        mkAsset("rej_tie", "rejected", "keth", "portrait", "front"),
        mkAsset("rej_exact", "rejected", "veshan", "portrait", "front"),
      ],
      comparisons: [],
      canonDocs: [],
      rubricDocs: [],
      yield: {
        totalAssets: 5,
        assetsWithRecords: 5,
        assetsWithStatus: 5,
        assetsInComparisons: 0,
        assetsWithCanonLinks: 0,
        orphanAssets: 0,
        explicitComparisons: 0,
        syntheticComparisons: 0,
        recordCoverage: 1,
        comparisonCoverage: 0,
        wasteRate: 0,
      },
    };

    const generated = [...generateSyntheticPairs(repoInfo, "sys")];
    const byRej = new Map(generated.map((g) => [g.comparison.asset_b_id, g.comparison.asset_a_id]));
    assert.equal(byRej.get("rej_tie"), "app_lv");
    assert.equal(byRej.get("rej_exact"), "app_flv");
  });
});
