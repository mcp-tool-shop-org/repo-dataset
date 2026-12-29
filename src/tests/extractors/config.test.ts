import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigExtractor } from "../../extractors/config.js";
import { scanRepo } from "../../discovery/scanner.js";
import type { ExtractionContext, ExtractedPair, PipelineConfig } from "../../types.js";

async function collectPairs(extractor: ConfigExtractor, ctx: ExtractionContext): Promise<ExtractedPair[]> {
  const pairs: ExtractedPair[] = [];
  for await (const pair of extractor.extract(ctx)) {
    pairs.push(pair);
  }
  return pairs;
}

function makeConfig(repoPath: string, overrides?: Partial<PipelineConfig>): PipelineConfig {
  return {
    repoPath,
    repoName: "test/repo",
    outputDir: "/tmp/test-output",
    format: "alpaca",
    extractors: ["config"],
    maxTokens: 2048,
    minTokens: 5,
    maxCommits: 100,
    include: [],
    exclude: [],
    pipeToBackpropagate: false,
    json: false,
    balance: null,
    fimRate: 0.5,
    fimSpmRate: 0.5,
    globalMaxPairs: 100_000,
    ...overrides,
  };
}

describe("ConfigExtractor", () => {
  let tempDir: string;
  const extractor = new ConfigExtractor();

  before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "config-ext-"));
    await mkdir(join(tempDir, ".github", "workflows"), { recursive: true });
    await mkdir(join(tempDir, "private"), { recursive: true });

    await writeFile(
      join(tempDir, "package.json"),
      JSON.stringify({ name: "demo", version: "1.0.0", scripts: { test: "node --test", build: "tsc" } }, null, 2)
    );
    await writeFile(
      join(tempDir, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", strict: true, outDir: "dist" } }, null, 2)
    );
    await writeFile(
      join(tempDir, "Dockerfile"),
      "# Base image\nFROM node:22-alpine\nWORKDIR /app\nCOPY . .\nRUN npm ci && npm run build\nCMD [\"node\", \"dist/index.js\"]\n"
    );
    await writeFile(
      join(tempDir, ".github", "workflows", "ci.yml"),
      "name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n"
    );
    await writeFile(
      join(tempDir, "private", "package.json"),
      JSON.stringify({ name: "private-sub", version: "0.0.1", scripts: { lint: "eslint ." } }, null, 2)
    );
    await writeFile(
      join(tempDir, "vitest.config.ts"),
      "export default { test: { globals: true, environment: 'node', timeout: 10000 } };\n"
    );
    await writeFile(
      join(tempDir, ".eslintrc.json"),
      JSON.stringify({ root: true, env: { node: true, es2022: true }, rules: { semi: ["error", "always"] } }, null, 2)
    );
    await writeFile(
      join(tempDir, ".prettierrc.json"),
      JSON.stringify({ singleQuote: false, semi: true, printWidth: 100, trailingComma: "es5" }, null, 2)
    );
    await writeFile(
      join(tempDir, "vite.config.ts"),
      "export default { build: { target: 'es2022', sourcemap: true, outDir: 'dist' } };\n"
    );
    await writeFile(
      join(tempDir, "jest.config.js"),
      "module.exports = { testEnvironment: 'node', collectCoverage: true, verbose: true };\n"
    );
    await writeFile(
      join(tempDir, "webpack.config.js"),
      "module.exports = { mode: 'production', entry: './src/index.js', output: { filename: 'bundle.js' } };\n"
    );
    await writeFile(
      join(tempDir, "rollup.config.mjs"),
      "export default { input: 'src/index.js', output: { file: 'dist/bundle.mjs', format: 'esm' } };\n"
    );
    await writeFile(
      join(tempDir, "Makefile"),
      "# Build targets\nall:\n\tnpm run build\ntest:\n\tnpm test\nclean:\n\trm -rf dist\n"
    );
    await writeFile(
      join(tempDir, "CMakeLists.txt"),
      "cmake_minimum_required(VERSION 3.20)\nproject(demo VERSION 1.0)\nadd_executable(demo main.cpp)\n"
    );
  });

  after(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("extracts recognized config files with accurate subTypes and signal_type", async () => {
    const info = await scanRepo(tempDir, [], []);
    const config = makeConfig(tempDir);
    const ctx: ExtractionContext = { repoPath: tempDir, repoName: "test/repo", repoInfo: info, config, headSha: null };

    const pairs = await collectPairs(extractor, ctx);
    assert.ok(pairs.length >= 4, `Expected >= 4 config pairs, got ${pairs.length}`);

    const byFile = new Map(pairs.map((p) => [p.metadata.file, p]));
    assert.equal(byFile.get("package.json")?.metadata.extractor_type, "config:package");
    assert.equal(byFile.get("tsconfig.json")?.metadata.extractor_type, "config:build");
    assert.equal(byFile.get("Dockerfile")?.metadata.extractor_type, "config:container");
    assert.equal(byFile.get(".github/workflows/ci.yml")?.metadata.extractor_type, "config:ci");
    for (const p of pairs) {
      assert.equal(p.metadata.signal_type, "config");
      assert.equal(p.metadata.source, "config");
    }
  });

  it("honors config.exclude filter", async () => {
    const info = await scanRepo(tempDir, [], ["private/**", ".github/**"]);
    const config = makeConfig(tempDir, { exclude: ["private/**", ".github/**"] });
    const ctx: ExtractionContext = { repoPath: tempDir, repoName: "test/repo", repoInfo: info, config, headSha: null };

    const pairs = await collectPairs(extractor, ctx);
    const files = pairs.map((p) => p.metadata.file);
    assert.ok(!files.some((f) => f?.startsWith("private/")), "private/** must be excluded");
    assert.ok(!files.some((f) => f?.startsWith(".github/")), ".github/** must be excluded");
    assert.ok(files.includes("package.json"), "Root package.json should still be included");
  });

  it("honors config.include filter", async () => {
    const info = await scanRepo(tempDir, ["Dockerfile"], []);
    const config = makeConfig(tempDir, { include: ["Dockerfile"] });
    const ctx: ExtractionContext = { repoPath: tempDir, repoName: "test/repo", repoInfo: info, config, headSha: null };

    const pairs = await collectPairs(extractor, ctx);
    assert.equal(pairs.length, 1);
    assert.equal(pairs[0].metadata.file, "Dockerfile");
  });
});
