import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { estimateTokens } from "../pipeline/tokens.js";
import { chunkText } from "../pipeline/chunker.js";
import { shouldInclude, isBinary, isVendored, isGenerated } from "../discovery/filters.js";
import { Deduplicator } from "../pipeline/dedup.js";
import { applyBalance } from "../pipeline/balance.js";
import { getFormatter, getAllFormats } from "../formatters/registry.js";
import { validateDistribution, type ParsedPair } from "../validate/distribution.js";
import { validateContent } from "../validate/content.js";
import { validateContamination } from "../validate/contamination.js";
import { computeScore } from "../validate/scoring.js";
import { validateStructural } from "../validate/structural.js";
import { runValidation } from "../validate/report.js";
import { detectFormat, parseImageInfo, validateImage, resolveImageRef } from "../visual/image.js";
import { scanVisualRepo, isInsideRepo } from "../visual/scanner.js";
import type { ExtractedPair, ExtractorName } from "../types.js";

const PROTOTYPE_KEYS = ["__proto__", "constructor", "toString", "valueOf", "hasOwnProperty", "prototype"];

const arbProtoOrString = fc.oneof(
  fc.constantFrom(...PROTOTYPE_KEYS),
  fc.string({ maxLength: 40 }),
);

const arbExtractedPair: fc.Arbitrary<ExtractedPair> = fc.record({
  instruction: fc.string({ maxLength: 200 }),
  input: fc.string({ maxLength: 200 }),
  output: fc.string({ maxLength: 200 }),
  metadata: fc.record({
    id: fc.string({ maxLength: 32 }),
    source: fc.oneof(
      fc.constantFrom<ExtractorName>("code", "commits", "docs", "tests", "config"),
      fc.constantFrom(...PROTOTYPE_KEYS) as fc.Arbitrary<ExtractorName>,
    ),
    repo_name: fc.string({ maxLength: 32 }),
    file: fc.option(fc.string({ maxLength: 64 }), { nil: null }),
    language: fc.option(arbProtoOrString, { nil: null }),
    commit_sha: fc.option(fc.string({ maxLength: 40 }), { nil: null }),
    line_start: fc.option(fc.integer({ min: 0, max: 10000 }), { nil: null }),
    line_end: fc.option(fc.integer({ min: 0, max: 10000 }), { nil: null }),
    extractor_type: fc.constant("code:function" as const),
    extractor_version: fc.constant("0.2.0"),
    extracted_at: fc.constant("2026-01-01T00:00:00.000Z"),
    tokens: fc.integer({ min: 0, max: 5000 }),
    char_count: fc.integer({ min: 0, max: 20000 }),
    has_docstring: fc.boolean(),
    has_tests: fc.boolean(),
    complexity: fc.constantFrom("low" as const, "medium" as const, "high" as const),
    quality_score: fc.double({ min: 0, max: 1, noNaN: true }),
    signal_type: fc.oneof(
      fc.constantFrom("implementation" as const, "explanation" as const, "documentation" as const, "test_generation" as const, "change_explanation" as const, "config" as const, "completion" as const),
      fc.constantFrom(...PROTOTYPE_KEYS) as unknown as fc.Arbitrary<"implementation">,
    ),
  }),
});

describe("property-based fuzzing (fast-check)", () => {
  let tempDir: string;

  before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "repo-dataset-fuzz-"));
  });

  after(async () => {
    await rm(tempDir, { recursive: true, force: true });
    // Ensure no prototype pollution occurred anywhere in the suite
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it("estimateTokens always returns a finite non-negative integer even for prototype-key languages", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 500 }), fc.option(arbProtoOrString, { nil: undefined }), (text, lang) => {
        const result = estimateTokens(text, lang);
        assert.equal(Number.isInteger(result), true);
        assert.ok(result >= 0);
        if (text.length === 0) assert.equal(result, 0);
        else assert.ok(result >= 1);
      }),
      { numRuns: 300 },
    );
  });

  it("chunkText terminates and respects bounds for arbitrary text, maxTokens, and overlapLines", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 800 }),
        fc.oneof(fc.integer({ min: -5, max: 300 }), fc.constant(NaN), fc.constant(Infinity)),
        fc.oneof(fc.integer({ min: -5, max: 20 }), fc.constant(NaN)),
        (text, maxTokens, overlapLines) => {
          const chunks = chunkText(text, maxTokens, overlapLines);
          assert.ok(Array.isArray(chunks));
          if (!Number.isFinite(maxTokens) || maxTokens <= 0 || !text) {
            assert.equal(chunks.length, 0);
            return;
          }
          const lineCount = text.split("\n").length;
          for (const chunk of chunks) {
            assert.ok(chunk.text.trim().length > 0);
            assert.ok(chunk.startLine >= 0);
            assert.ok(chunk.endLine >= chunk.startLine);
            assert.ok(chunk.endLine < lineCount);
            assert.ok(Number.isFinite(chunk.tokens) && chunk.tokens > 0);
          }
        },
      ),
      { numRuns: 250 },
    );
  });

  it("shouldInclude handles arbitrary paths, adversarial globs, and null bytes in linear time", () => {
    const arbGlob = fc.oneof(
      fc.constantFrom("", "**", "*", "**/**/**/**/**/**/*a", "****a", "a*a*a*a*a*a*a*a*a*b", "src/*.ts", "[config].ts", "a\0b"),
      fc.string({ maxLength: 40 }),
    );
    fc.assert(
      fc.property(
        fc.oneof(fc.string({ maxLength: 80 }), fc.constant("a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/b"), fc.constant("foo\0bar.ts")),
        fc.array(arbGlob, { maxLength: 4 }),
        fc.array(arbGlob, { maxLength: 4 }),
        (relPath, include, exclude) => {
          const b1 = isBinary(relPath);
          const b2 = isVendored(relPath);
          const b3 = isGenerated(relPath);
          const inc = shouldInclude(relPath, include, exclude);
          assert.equal(typeof b1, "boolean");
          assert.equal(typeof b2, "boolean");
          assert.equal(typeof b3, "boolean");
          assert.equal(typeof inc, "boolean");
          if (relPath.includes("\0") || relPath === "") {
            assert.equal(inc, false);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("Deduplicator never crashes and strictly flags repeated identical pairs", () => {
    fc.assert(
      fc.property(fc.array(arbExtractedPair, { maxLength: 30 }), (pairs) => {
        const dedup = new Deduplicator();
        let unique = 0;
        for (const p of pairs) {
          const dup = dedup.isDuplicate(p);
          assert.equal(typeof dup, "boolean");
          if (!dup) unique++;
        }
        assert.ok(dedup.count >= unique);
        assert.ok(dedup.count <= pairs.length);
        if (pairs.length > 0) {
          assert.equal(dedup.isDuplicate(pairs[0]), true);
        }
      }),
      { numRuns: 150 },
    );
  });

  it("applyBalance resists prototype-key sources and preserves counts/caps", () => {
    fc.assert(
      fc.property(
        fc.array(arbExtractedPair, { maxLength: 40 }),
        fc.integer({ min: 1, max: 10 }),
        (pairs, cap) => {
          const res = applyBalance(pairs, {
            ratios: { code: 3, docs: 1, tests: 2 },
            maxPairs: { code: cap, docs: cap },
            minPairs: { code: 1 },
          });
          assert.ok(res.pairs.length <= pairs.length);
          assert.ok(Number.isFinite(res.before.code?.avgQuality ?? 0));
          assert.ok(Number.isFinite(res.after.code?.avgQuality ?? 0));
          if (res.after.code) assert.ok(res.after.code.pairs <= cap);
          if (res.after.docs) assert.ok(res.after.docs.pairs <= cap);
          assert.equal(({} as Record<string, unknown>).polluted, undefined);
        },
      ),
      { numRuns: 150 },
    );
  });

  it("all 7 formatters emit valid JSON for arbitrary ExtractedPair values", () => {
    const formats = getAllFormats();
    fc.assert(
      fc.property(
        fc.constantFrom(...formats),
        arbExtractedPair,
        fc.boolean(),
        (format, pair, includeMetadata) => {
          const formatter = getFormatter(format, 0.5, 0.5, { includeMetadata });
          const line = formatter.formatPair(pair);
          const parsed: unknown = JSON.parse(line);
          assert.equal(typeof parsed, "object");
          assert.notEqual(parsed, null);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("validation pipeline (distribution, content, contamination, scoring) handles arbitrary ParsedPairs without NaN or crashes", () => {
    const arbParsedPair: fc.Arbitrary<ParsedPair> = fc.record({
      tokens: fc.oneof(fc.integer({ min: 0, max: 5000 }), fc.constant(-10), fc.constant(NaN)),
      source: arbProtoOrString,
      signalType: fc.option(arbProtoOrString, { nil: null }),
      text: fc.string({ maxLength: 300 }),
      instruction: fc.string({ maxLength: 150 }),
    });

    fc.assert(
      fc.property(fc.array(arbParsedPair, { maxLength: 25 }), (pairs) => {
        const dist = validateDistribution(pairs);
        assert.ok(Number.isFinite(dist.tokenStats.mean));
        assert.ok(Number.isFinite(dist.tokenStats.cv));
        assert.ok(Number.isFinite(dist.sourceEntropy));
        assert.ok(Number.isFinite(dist.signalEntropy));

        const files = new Set(pairs.map((_, i) => `file_${i}.ts`));
        const content = validateContent(pairs, files);
        assert.ok(Number.isFinite(content.nearDuplicatePct));
        assert.ok(Number.isFinite(content.vocabularyTTR));

        const contam = validateContamination(pairs);
        assert.ok(contam.scorePenalty <= 0);

        const score = computeScore(
          { pass: true, totalLines: pairs.length, validLines: pairs.length, emptyFields: 0, encodingErrors: 0, truncatedLines: 0, oversizedLines: 0 },
          dist,
          content,
          pairs.length,
          contam,
        );
        assert.ok(Number.isFinite(score.score));
        assert.ok(score.score >= 0 && score.score <= 100);
      }),
      { numRuns: 150 },
    );
  });

  it("image parsers (detectFormat, parseImageInfo, validateImage) handle arbitrary & header-mutated byte buffers", () => {
    const arbHeaderMutated = fc.oneof(
      fc.uint8Array({ minLength: 0, maxLength: 128 }),
      fc.uint8Array({ minLength: 0, maxLength: 64 }).map((tail) => {
        const png = new Uint8Array(8 + tail.length);
        png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        png.set(tail, 8);
        return png;
      }),
      fc.uint8Array({ minLength: 0, maxLength: 64 }).map((tail) => {
        const jpg = new Uint8Array(3 + tail.length);
        jpg.set([0xff, 0xd8, 0xff]);
        jpg.set(tail, 3);
        return jpg;
      }),
      fc.uint8Array({ minLength: 0, maxLength: 64 }).map((tail) => {
        const webp = new Uint8Array(12 + tail.length);
        webp.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
        webp.set(tail, 12);
        return webp;
      }),
    );

    fc.assert(
      fc.property(arbHeaderMutated, (bytes) => {
        const buf = Buffer.from(bytes);
        const fmt = detectFormat(buf);
        assert.ok(fmt === null || fmt === "png" || fmt === "jpeg" || fmt === "webp");
        const info = parseImageInfo(buf);
        if (info !== null) {
          assert.equal(info.bytes, buf.length);
          assert.equal(typeof info.valid, "boolean");
          assert.ok(info.width >= 0 && info.height >= 0);
        }
        const val = validateImage(buf);
        assert.equal(typeof val.valid, "boolean");
      }),
      { numRuns: 400 },
    );
  });

  it("isInsideRepo and resolveImageRef reject path traversal and null bytes", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constantFrom("../secret.png", "../../etc/passwd", "..\\..\\secret.png", "foo\0bar.png", "/etc/passwd", "C:\\Windows\\win.ini"),
          fc.string({ maxLength: 40 }).map((s) => `../${s}`),
        ),
        async (evilPath) => {
          assert.equal(isInsideRepo(tempDir, evilPath), false);
          const ref = await resolveImageRef(tempDir, evilPath, false);
          assert.equal(ref.valid, false);
          assert.equal(ref.error, "path escapes repository");
        },
      ),
      { numRuns: 60 },
    );

    // Legitimate filename starting with .. inside the repo must still be allowed
    assert.equal(isInsideRepo(tempDir, "..sprite.png"), true);
  });

  it("validateStructural and runValidation handle arbitrary malformed JSONL lines without crashing", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc.constantFrom("null", "123", "true", "[]", "\"str\"", "{bad json", "{\"text\":123}", "{\"instruction\":null}", "{\"__proto__\":{\"polluted\":true}}"),
            fc.json(),
            fc.string({ maxLength: 100 }),
          ),
          { maxLength: 15 },
        ),
        async (lines) => {
          const jsonlFile = join(tempDir, "fuzz.jsonl");
          await writeFile(jsonlFile, lines.join("\n"), "utf-8");
          const structural = await validateStructural(jsonlFile);
          assert.ok(structural.validLines <= structural.totalLines);
          const report = await runValidation(jsonlFile);
          assert.ok(report.scoring.score >= 0 && report.scoring.score <= 100);
          assert.equal(({} as Record<string, unknown>).polluted, undefined);
        },
      ),
      { numRuns: 40 },
    );
  });

  it("scanVisualRepo safely handles malformed records, non-string asset_path, traversal, and __proto__ payloads", async () => {
    let iter = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constant("null"),
          fc.constant("[]"),
          fc.constant("42"),
          fc.constant(JSON.stringify({ id: "fuzz", asset_path: 123, status: "approved", tags: "bad" })),
          fc.constant(JSON.stringify({ id: "fuzz2", asset_path: "../../etc/passwd", status: "approved" })),
          fc.constant("{\"id\":\"proto\",\"__proto__\":{\"polluted\":true},\"tags\":{\"__proto__\":[\"x\"]},\"status\":\"approved\"}"),
          fc.json(),
        ),
        async (recordJson) => {
          const repoDir = join(tempDir, `vis-${iter++}`);
          await mkdir(join(repoDir, "records"), { recursive: true });
          await mkdir(join(repoDir, "comparisons"), { recursive: true });
          await writeFile(join(repoDir, "records", "fuzz.json"), recordJson, "utf-8");
          await writeFile(join(repoDir, "comparisons", "cmp.json"), recordJson, "utf-8");

          const info = await scanVisualRepo(repoDir, { validateImages: false });
          for (const asset of info.assets) {
            if (asset.asset_path) {
              assert.equal(isInsideRepo(repoDir, asset.asset_path), true);
            }
          }
          assert.equal(({} as Record<string, unknown>).polluted, undefined);
        },
      ),
      { numRuns: 30 },
    );
  });
});
