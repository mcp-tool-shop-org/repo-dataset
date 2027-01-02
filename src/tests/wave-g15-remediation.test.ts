import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { resolveImageRef } from "../visual/image.js";
import { runVisualPipeline } from "../visual/runner.js";
import { piiScan, benchmarkSignatures, redactSensitiveText } from "../validate/contamination.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = resolve(__dirname, "..", "cli.js");
const DIR_LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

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

describe("Wave G15 remediation", () => {
  let tempDir: string;

  before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "repo-dataset-g15-"));
  });

  after(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("resolveImageRef rejects symlink escapes outside repoPath via realpath", async () => {
    const repo = join(tempDir, "sym-repo");
    const outside = join(tempDir, "outside-secret");
    await mkdir(repo, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "leak.png"), makeValidPng(64, 64));
    await symlink(outside, join(repo, "linked"), DIR_LINK_TYPE);

    const escaped = await resolveImageRef(repo, "linked/leak.png", false);
    assert.equal(escaped.valid, false);
    assert.equal(escaped.error, "path escapes repository");

    const missing = await resolveImageRef(repo, "does-not-exist.png", false);
    assert.equal(missing.valid, false);
    assert.equal(missing.error, "file not found");
  });

  it("visual export rewrites copied image paths to images/<relPath> and emits visual_pointwise scores", async () => {
    const repo = join(tempDir, "visual-pointwise-repo");
    const outDir = join(tempDir, "visual-pointwise-out");
    await mkdir(join(repo, "assets", "approved"), { recursive: true });
    await mkdir(join(repo, "records"), { recursive: true });
    await writeFile(join(repo, "assets", "approved", "hero.png"), makeValidPng(128, 128));
    await writeFile(
      join(repo, "records", "hero.json"),
      JSON.stringify({
        id: "hero",
        asset_path: "assets/approved/hero.png",
        status: "approved",
        tags: ["salt-road", "portrait"],
        judgment: {
          status: "approved",
          explanation: "Matches palette and silhouette.",
          rubric_scores: { silhouette: 0.95, palette: 0.88 },
        },
      }),
    );

    const res = await runVisualPipeline({
      repoPath: repo,
      repoName: "salt-road-test",
      outputDir: outDir,
      format: "visual_pointwise",
      extractors: ["asset_record"],
      generateSyntheticPairs: false,
      json: true,
      embed: false,
      allowIncomplete: false,
      copyImages: true,
    });

    assert.equal(res.totalTrainingUnits, 1);
    const lines = (await readFile(res.outputPath, "utf-8")).trim().split("\n");
    assert.equal(lines.length, 1);
    const row = JSON.parse(lines[0]) as { image: string; scores: Record<string, number> };
    assert.equal(row.image, "images/assets/approved/hero.png");
    assert.deepEqual(row.scores, { silhouette: 0.95, palette: 0.88 });
    const copiedStat = await stat(join(outDir, row.image));
    assert.ok(copiedStat.isFile(), "rewritten image path must exist relative to dataset.jsonl");
  });

  it("contamination scanner detects SSN and US phone PII and avoids false-positive on prose 'longest'", () => {
    const ssnSample = "Account SSN " + "123" + "-" + "45" + "-" + "6789" + " on file";
    const phoneSample = "Call support at (555) " + "234" + "-" + "5678 tomorrow";
    assert.ok(piiScan(ssnSample).some((h) => h.name === "SSN"));
    assert.ok(piiScan(phoneSample).some((h) => h.name === "Phone Number"));

    const redacted = redactSensitiveText(`${ssnSample}; ${phoneSample}`);
    assert.ok(!redacted.includes("123-45-6789"));
    assert.ok(!redacted.includes("234-5678"));
    assert.ok(redacted.includes("[REDACTED]"));

    // Prose containing "longest" must NOT false-positive, while def longest(...) DOES match
    assert.equal(benchmarkSignatures("Find the longest path in the build graph.").length, 0);
    assert.ok(
      benchmarkSignatures("def longest(strings: List[str]) -> Optional[str]:").some(
        (h) => h.name === "HumanEval: longest",
      ),
    );
  });

  it("visual validate fails on contaminated visual dataset and merge supports --json", async () => {
    const fakeSecret = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
    const contaminatedVis = join(tempDir, "contaminated-visual.jsonl");
    await writeFile(
      contaminatedVis,
      JSON.stringify({
        id: "c1",
        task: "classify",
        images: ["a.png"],
        messages: [
          { role: "user", content: [{ type: "text", text: `Token leak ${fakeSecret}` }] },
        ],
        binding: { has_image: true, has_canon: true, has_judgment: true, triangle_complete: true },
      }) + "\n",
    );

    const vRes = runCli(["visual", "validate", "--json", contaminatedVis]);
    assert.equal(vRes.exitCode, 1);
    const vJson = JSON.parse(vRes.stdout);
    assert.equal(vJson.pass, false);
    assert.equal(vJson.contamination.pass, false);
    assert.ok(vJson.contamination.secretCount >= 1);

    const f1 = join(tempDir, "m1.jsonl");
    const f2 = join(tempDir, "m2.jsonl");
    const merged = join(tempDir, "merged.jsonl");
    await writeFile(f1, '{"text":"a"}\n{"text":"b"}\n');
    await writeFile(f2, '{"text":"b"}\n{"text":"c"}\n');
    const mRes = runCli(["merge", "--json", f1, f2, "--output", merged]);
    assert.equal(mRes.exitCode, 0);
    const mJson = JSON.parse(mRes.stdout);
    assert.equal(mJson.inputFiles, 2);
    assert.equal(mJson.uniqueLines, 3);
    assert.equal(mJson.duplicatesRemoved, 1);
  });
});
