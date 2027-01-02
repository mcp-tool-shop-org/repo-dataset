import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile, mkdir, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = resolve(__dirname, "..", "cli.js");
const VISUAL_FIXTURE = resolve(__dirname, "..", "..", "src", "tests", "fixtures", "visual-corpus");

function run(args: string[], cwd?: string): { stdout: string; stderr: string; exitCode: number } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      cwd: cwd || process.cwd(),
      encoding: "utf-8",
      timeout: 30000,
    });
    return { stdout, stderr: "", exitCode: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; status?: number };
    return { stdout: e.stdout || "", stderr: e.stderr || "", exitCode: e.status ?? 1 };
  }
}

describe("CLI", () => {
  it("prints help", () => {
    const { stdout, exitCode } = run(["help"]);
    assert.equal(exitCode, 0);
    assert.ok(stdout.includes("repo-dataset"));
    assert.ok(stdout.includes("generate"));
    assert.ok(stdout.includes("inspect"));
  });

  it("prints version", () => {
    const { stdout, exitCode } = run(["--version"]);
    assert.equal(exitCode, 0);
    assert.ok(stdout.includes("repo-dataset"));
  });

  it("shows info", () => {
    const { stdout, exitCode } = run(["info"]);
    assert.equal(exitCode, 0);
    assert.ok(stdout.includes("alpaca"));
    assert.ok(stdout.includes("code"));
    assert.ok(stdout.includes("commits"));
  });

  it("errors on unknown command", () => {
    const { exitCode } = run(["nonexistent"]);
    assert.equal(exitCode, 1);
  });

  it("errors when no path given to generate", () => {
    const { exitCode } = run(["generate"]);
    assert.equal(exitCode, 1);
  });

  it("errors on invalid path", () => {
    const { exitCode } = run(["generate", "/nonexistent/path"]);
    assert.equal(exitCode, 1);
  });

  it("validate with no path exits 1", () => {
    const { exitCode } = run(["validate"]);
    assert.equal(exitCode, 1);
  });

  it("validate with nonexistent file exits 1", () => {
    const { exitCode } = run(["validate", "/nonexistent/dataset.jsonl"]);
    assert.equal(exitCode, 1);
  });

  it("validate with non-jsonl file exits 1", () => {
    const { exitCode } = run(["validate", "package.json"]);
    assert.equal(exitCode, 1);
  });

  it("info shows completion and fim", () => {
    const { stdout, exitCode } = run(["info"]);
    assert.equal(exitCode, 0);
    assert.ok(stdout.includes("completion"), "Should show completion format");
    assert.ok(stdout.includes("fim"), "Should show fim format");
  });

  it("info shows auto-balance", () => {
    const { stdout, exitCode } = run(["info"]);
    assert.equal(exitCode, 0);
    assert.ok(stdout.includes("auto-balance") || stdout.includes("balance"), "Should mention balance");
  });

  it("visual generate with no path exits 1", () => {
    const { exitCode } = run(["visual", "generate"]);
    assert.equal(exitCode, 1);
  });

  it("visual bogus subcommand exits 1", () => {
    const { exitCode } = run(["visual", "bogus"]);
    assert.equal(exitCode, 1);
  });

  it("info shows visual formats", () => {
    const { stdout, exitCode } = run(["info"]);
    assert.equal(exitCode, 0);
    assert.ok(
      stdout.includes("visual_universal") || stdout.includes("visual_dpo") || stdout.includes("visual"),
      "Should show visual formats"
    );
  });

  it("help documents all implemented flags", () => {
    const { stdout, exitCode } = run(["--help"]);
    assert.equal(exitCode, 0);
    for (const flag of [
      "--repo-name",
      "--fim-spm-rate",
      "--max-per-task",
      "--min-resolution",
      "--max-resolution",
      "--seed",
    ]) {
      assert.ok(stdout.includes(flag), `Help output must document ${flag}`);
    }
  });

  describe("boolean flag placement, real repo workflows, and visual validate", () => {
    let tempDir: string;
    let repoDir: string;

    before(async () => {
      tempDir = await mkdtemp(join(tmpdir(), "cli-int-test-"));
      repoDir = join(tempDir, "sample-git-repo");
      await mkdir(join(repoDir, "src"), { recursive: true });
      await writeFile(
        join(repoDir, "src", "calc.ts"),
        `/**
 * Adds two integers and validates finite bounds before returning the sum.
 */
export function addNumbers(a: number, b: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(b)) {
    throw new Error("Inputs must be finite numbers");
  }
  return a + b;
}
`
      );
      await writeFile(
        join(repoDir, "README.md"),
        "# Calc Repo\n\n## Overview\n\nProvides deterministic arithmetic helpers for CLI integration testing.\n"
      );
      execFileSync("git", ["init"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["add", "-A"], { cwd: repoDir, stdio: "pipe" });
      execFileSync(
        "git",
        ["-c", "user.email=test@test.com", "-c", "user.name=Test", "commit", "-m", "Initial commit with arithmetic module"],
        { cwd: repoDir, stdio: "pipe" }
      );
    });

    after(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    it("boolean flags before positional path do not eat the path", () => {
      const r1 = run(["inspect", "--json", "--auto-balance", repoDir]);
      assert.equal(r1.exitCode, 0, `inspect --json --auto-balance <repo> failed: ${r1.stdout}${r1.stderr}`);
      const parsed1 = JSON.parse(r1.stdout);
      assert.ok(parsed1.totalFiles >= 2);

      const r2 = run(["--json", "inspect", repoDir]);
      assert.equal(r2.exitCode, 0, `--json inspect <repo> failed: ${r2.stdout}${r2.stderr}`);
      const parsed2 = JSON.parse(r2.stdout);
      assert.equal(parsed2.totalFiles, parsed1.totalFiles);
    });

    it("generate with --json --auto-balance --seed --validate before positional path succeeds", async () => {
      const outDir = join(tempDir, "gen-out");
      const res = run([
        "generate",
        "--json",
        "--auto-balance",
        "--extractors", "code,docs",
        "--include-metadata",
        "--validate",
        "--seed", "7",
        "--min-tokens", "5",
        "--output", outDir,
        repoDir,
      ]);
      assert.equal(res.exitCode, 0, `generate failed: ${res.stdout}${res.stderr}`);
      const parsed = JSON.parse(res.stdout);
      assert.ok(parsed.pairsAfterBalance > 0);
      assert.ok(parsed.validation?.structural?.pass === true);
      assert.ok(parsed.validation?.contamination?.pass === true);
      const manifest = JSON.parse(await readFile(parsed.manifestPath, "utf-8"));
      assert.match(manifest.dataset_sha256, /^[0-9a-f]{64}$/);
      assert.equal("path" in manifest.source_repo, false);

      // With commits extractor emitting commit author email PII, --validate must fail with exit 1
      const piiOut = join(tempDir, "gen-out-pii");
      const piiRes = run([
        "generate",
        "--json",
        "--extractors", "commits",
        "--validate",
        "--min-tokens", "5",
        "--output", piiOut,
        repoDir,
      ]);
      assert.equal(piiRes.exitCode, 1);
      const piiParsed = JSON.parse(piiRes.stdout);
      assert.equal(piiParsed.validation?.contamination?.pass, false);
    });

    it("generate --stdout streams JSONL to stdout", () => {
      const res = run(["generate", "--stdout", "--min-tokens", "5", repoDir]);
      assert.equal(res.exitCode, 0);
      const lines = res.stdout.trim().split("\n").filter(Boolean);
      assert.ok(lines.length > 0);
      assert.doesNotThrow(() => JSON.parse(lines[0]));
    });

    it("merge deduplicates JSONL files", async () => {
      const f1 = join(tempDir, "m1.jsonl");
      const f2 = join(tempDir, "m2.jsonl");
      const merged = join(tempDir, "merged.jsonl");
      const lineA = JSON.stringify({ instruction: "A", input: "", output: "1" });
      const lineB = JSON.stringify({ instruction: "B", input: "", output: "2" });
      await writeFile(f1, `${lineA}\n${lineB}\n`);
      await writeFile(f2, `${lineB}\n`);

      const res = run(["merge", f1, f2, "--output", merged]);
      assert.equal(res.exitCode, 0);
      const mergedLines = (await readFile(merged, "utf-8")).trim().split("\n").filter(Boolean);
      assert.equal(mergedLines.length, 2);
    });

    it("visual inspect and generate accept --max-per-task, --min-resolution, --max-resolution, --seed", () => {
      const outDir = join(tempDir, "vis-trl-out");
      const insp = run([
        "visual", "inspect", "--json",
        "--min-quality", "0.1",
        "--max-per-task", "2",
        "--min-resolution", "1",
        "--max-resolution", "4096",
        "--seed", "99",
        VISUAL_FIXTURE,
      ]);
      assert.equal(insp.exitCode, 0, `visual inspect failed: ${insp.stdout}${insp.stderr}`);
      const inspJson = JSON.parse(insp.stdout);
      assert.ok(inspJson.totalAssets > 0);

      const gen = run([
        "visual", "generate", "--json", "--no-copy-images", "--allow-incomplete",
        "--format", "trl",
        "--max-per-task", "2",
        "--min-resolution", "1",
        "--max-resolution", "4096",
        "--output", outDir,
        VISUAL_FIXTURE,
      ]);
      assert.equal(gen.exitCode, 0, `visual generate failed: ${gen.stdout}${gen.stderr}`);
      const genJson = JSON.parse(gen.stdout);
      assert.ok(genJson.totalTrainingUnits > 0);

      // visual validate must recognize TRL framework-native export accurately
      const val = run(["visual", "validate", "--json", genJson.outputPath]);
      assert.equal(val.exitCode, 0, `visual validate TRL failed: ${val.stdout}${val.stderr}`);
      const valJson = JSON.parse(val.stdout);
      assert.equal(valJson.pass, true);
      assert.ok(valJson.inferredBindingCount > 0);
      assert.ok(valJson.triangleCompletionRate > 0);
    });

    it("visual validate scores all framework-native formats accurately and exits 1 on empty/invalid JSONL", async () => {
      const nativeFile = join(tempDir, "native-visual.jsonl");
      const records = [
        // axolotl
        { messages: [{ role: "user", content: [{ type: "image", path: "a.png" }, { type: "text", text: "Judge style" }] }, { role: "assistant", content: [{ type: "text", text: "Approved: clean palette" }] }] },
        // llava
        { id: "u1", image: "b.png", conversations: [{ from: "human", value: "<image>\nEvaluate" }, { from: "gpt", value: "Rejected: noisy edges" }] },
        // llama_factory DPO
        { images: ["c1.png", "c2.png"], conversations: [{ from: "human", value: "Compare <image> <image>" }], chosen: { from: "gpt", value: "A is better" }, rejected: { from: "gpt", value: "B is better" } },
        // qwen2vl
        { query: "Critique <image>", response: "Matches canon", rejected_response: "Off-model", images: ["d.png"] },
        // visual_kto
        { image: "e.png", prompt: "Does this match?", completion: "Yes, approved", label: true },
        // visual_universal with explicit binding
        { id: "u2", task: "classify", images: ["f.png"], messages: [], binding: { has_image: true, has_canon: true, has_judgment: true, triangle_complete: true }, metadata: { extractor: "asset_record" } },
      ];
      await writeFile(nativeFile, records.map((r) => JSON.stringify(r)).join("\n") + "\n");

      const okRes = run(["visual", "validate", "--json", nativeFile]);
      assert.equal(okRes.exitCode, 0);
      const parsed = JSON.parse(okRes.stdout);
      assert.equal(parsed.pass, true);
      assert.equal(parsed.validLines, 6);
      assert.equal(parsed.triangleComplete, 6);
      assert.equal(parsed.triangleCompletionRate, 100);
      assert.equal(parsed.hasBindingField, 1);
      assert.equal(parsed.inferredBindingCount, 5);
      assert.equal(parsed.taskCounts.preference, 2);
      assert.equal(parsed.taskCounts.classify, 2);
      assert.equal(parsed.taskCounts.sft, 2);

      // Text output also succeeds
      const textRes = run(["visual", "validate", nativeFile]);
      assert.equal(textRes.exitCode, 0);
      assert.ok(textRes.stdout.includes("Inferred (framework-native)"));

      // Invalid JSONL exits 1
      const badFile = join(tempDir, "bad-visual.jsonl");
      await writeFile(badFile, "{broken\n");
      const badRes = run(["visual", "validate", "--json", badFile]);
      assert.equal(badRes.exitCode, 1);

      // Empty JSONL exits 1
      const emptyFile = join(tempDir, "empty-visual.jsonl");
      await writeFile(emptyFile, "\n");
      const emptyRes = run(["visual", "validate", "--json", emptyFile]);
      assert.equal(emptyRes.exitCode, 1);
    });

    it("rejects invalid visual resolution bounds and invalid --seed", () => {
      const badRes = run(["visual", "inspect", "--min-resolution", "512", "--max-resolution", "256", VISUAL_FIXTURE]);
      assert.equal(badRes.exitCode, 1);

      const badSeed = run(["inspect", "--seed", "-5", repoDir]);
      assert.equal(badSeed.exitCode, 1);
    });

    it("covers text-mode generate/inspect/visual output, --balance/--max-pairs, and CLI error paths", async () => {
      // Text-mode inspect and generate with --balance, --max-pairs, --pipe-to-backpropagate, --validate
      const inspText = run(["inspect", "--min-tokens", "5", repoDir]);
      assert.equal(inspText.exitCode, 0);
      assert.ok(inspText.stdout.includes("Signal Distribution"));

      const outBal = join(tempDir, "gen-text-bal");
      const genText = run([
        "generate",
        "--extractors", "code,docs",
        "--balance", "code:3,docs:1",
        "--max-pairs", "code:10,docs:5",
        "--pipe-to-backpropagate",
        "--validate",
        "--min-tokens", "5",
        "--output", outBal,
        repoDir,
      ]);
      assert.equal(genText.exitCode, 0);
      assert.ok(genText.stdout.includes("backprop train"));

      // --max-pairs without --balance
      const outMaxOnly = join(tempDir, "gen-max-only");
      const genMax = run([
        "generate",
        "--max-pairs", "code:5",
        "--min-tokens", "5",
        "--output", outMaxOnly,
        repoDir,
      ]);
      assert.equal(genMax.exitCode, 0);

      // Text-mode visual inspect and generate
      const visInspText = run(["visual", "inspect", VISUAL_FIXTURE]);
      assert.equal(visInspText.exitCode, 0);
      assert.ok(visInspText.stdout.includes("Extraction yield"));

      const visOutText = join(tempDir, "vis-text-out");
      const visGenText = run(["visual", "generate", "--no-copy-images", "--output", visOutText, VISUAL_FIXTURE]);
      assert.equal(visGenText.exitCode, 0);
      assert.ok(visGenText.stdout.includes("Training units"));

      // Non-git directory errors for generate and inspect
      const nonGit = join(tempDir, "not-a-git-repo");
      await mkdir(nonGit, { recursive: true });
      assert.equal(run(["generate", nonGit]).exitCode, 1);
      assert.equal(run(["inspect", nonGit]).exitCode, 1);
      assert.equal(run(["inspect"]).exitCode, 1);
      assert.equal(run(["inspect", join(tempDir, "missing-dir")]).exitCode, 1);

      // Invalid format / extractor / balance / max-pairs / int / float flags
      assert.equal(run(["inspect", "--format", "bogus", repoDir]).exitCode, 1);
      assert.equal(run(["inspect", "--extractors", "bogus", repoDir]).exitCode, 1);
      assert.equal(run(["inspect", "--balance", "__proto__:1", repoDir]).exitCode, 1);
      assert.equal(run(["inspect", "--balance", "code:0", repoDir]).exitCode, 1);
      assert.equal(run(["inspect", "--max-pairs", "constructor:1", repoDir]).exitCode, 1);
      assert.equal(run(["inspect", "--max-pairs", "code:-2", repoDir]).exitCode, 1);
      assert.equal(run(["inspect", "--min-tokens", "0", repoDir]).exitCode, 1);
      assert.equal(run(["inspect", "--fim-rate", "2.5", repoDir]).exitCode, 1);
      assert.equal(run(["inspect", "--json", "--format", "bogus", repoDir]).exitCode, 1);

      // Visual CLI validation errors
      assert.equal(run(["visual", "generate", join(tempDir, "missing-vis")]).exitCode, 1);
      assert.equal(run(["visual", "inspect"]).exitCode, 1);
      assert.equal(run(["visual", "inspect", join(tempDir, "missing-vis")]).exitCode, 1);
      assert.equal(run(["visual", "validate"]).exitCode, 1);
      assert.equal(run(["visual", "validate", join(tempDir, "missing.jsonl")]).exitCode, 1);
      assert.equal(run(["visual", "inspect", "--format", "badfmt", VISUAL_FIXTURE]).exitCode, 1);
      assert.equal(run(["visual", "inspect", "--extractors", "badext", VISUAL_FIXTURE]).exitCode, 1);

      // Merge error paths
      assert.equal(run(["merge", join(tempDir, "only-one.jsonl"), "--output", join(tempDir, "m.jsonl")]).exitCode, 1);
      assert.equal(run(["merge", join(tempDir, "a.jsonl"), join(tempDir, "b.jsonl")]).exitCode, 1);
      assert.equal(run(["merge", join(tempDir, "a.jsonl"), join(tempDir, "b.jsonl"), "--output", join(tempDir, "m.jsonl")]).exitCode, 1);

      // Visual validate on contrastive, pointwise, and low-triangle warning
      const extraVis = join(tempDir, "extra-visual.jsonl");
      await writeFile(
        extraVis,
        [
          JSON.stringify({ positive_image: "p.png", negative_image: "n.png", margin: 0.8 }),
          JSON.stringify({ image: "s.png", scores: { palette: 0.9 } }),
          JSON.stringify({ custom: "unknown-schema" }),
        ].join("\n") + "\n"
      );
      const extraRes = run(["visual", "validate", extraVis]);
      assert.equal(extraRes.exitCode, 0);
      assert.ok(extraRes.stdout.includes("contrastive"));
      assert.ok(extraRes.stdout.includes("pointwise"));
      assert.ok(extraRes.stdout.includes("Low triangle completion"));
    });
  });
});
