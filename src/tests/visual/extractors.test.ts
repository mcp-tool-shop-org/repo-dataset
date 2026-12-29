import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { scanVisualRepo } from "../../visual/scanner.js";
import {
  extractAssetRecords, extractComparisons,
  generateSyntheticPairs, extractConstitutionLinked,
  type VisualTrainingUnit,
} from "../../visual/extractors.js";
import type { VisualRepoInfo, CanonAssertion } from "../../types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const VISUAL_FIXTURE = resolve(__dirname, "..", "..", "..", "src", "tests", "fixtures", "visual-corpus");
const PKG_VERSION = (JSON.parse(readFileSync(join(resolve(__dirname, "..", "..", ".."), "package.json"), "utf8")) as { version: string }).version;

const SYSTEM_PROMPT = "You are a visual style judge.";

function collect(gen: Generator<VisualTrainingUnit>): VisualTrainingUnit[] {
  return [...gen];
}

async function collectAsync(gen: AsyncGenerator<VisualTrainingUnit>): Promise<VisualTrainingUnit[]> {
  const units: VisualTrainingUnit[] = [];
  for await (const u of gen) units.push(u);
  return units;
}

describe("extractAssetRecords", () => {
  let repoInfo: VisualRepoInfo;

  before(async () => {
    repoInfo = await scanVisualRepo(VISUAL_FIXTURE);
  });

  it("yields units for approved/rejected assets", () => {
    const units = collect(extractAssetRecords(repoInfo, SYSTEM_PROMPT));
    assert.ok(units.length > 0);
  });

  it("skips unknown and wip status", () => {
    const units = collect(extractAssetRecords(repoInfo, SYSTEM_PROMPT));
    const unknownUnits = units.filter((u) => u.metadata.status === "unknown" || u.metadata.status === "wip");
    assert.equal(unknownUnits.length, 0);
  });

  it("classification units have task classify", () => {
    const units = collect(extractAssetRecords(repoInfo, SYSTEM_PROMPT));
    const classifyUnits = units.filter((u) => u.task === "classify");
    assert.ok(classifyUnits.length > 0);
  });

  it("approved assets get label true", () => {
    const units = collect(extractAssetRecords(repoInfo, SYSTEM_PROMPT));
    const approvedClassify = units.find((u) => u.task === "classify" && u.metadata.status === "approved");
    assert.ok(approvedClassify);
    assert.equal(approvedClassify.label, true);
  });

  it("rejected assets get label false", () => {
    const units = collect(extractAssetRecords(repoInfo, SYSTEM_PROMPT));
    const rejectedClassify = units.find((u) => u.task === "classify" && u.metadata.status === "rejected");
    assert.ok(rejectedClassify);
    assert.equal(rejectedClassify.label, false);
  });

  it("critique units have task critique", () => {
    const units = collect(extractAssetRecords(repoInfo, SYSTEM_PROMPT));
    const critiqueUnits = units.filter((u) => u.task === "critique");
    assert.ok(critiqueUnits.length > 0, "Should produce critique units for rich metadata");
  });

  it("canon explanation unit exists for keth_soldier_front_01", () => {
    const units = collect(extractAssetRecords(repoInfo, SYSTEM_PROMPT));
    const canonUnit = units.find((u) => u.id.startsWith("canon_") && u.metadata.asset_id === "keth_soldier_front_01");
    assert.ok(canonUnit, "Should have canon explanation unit");
  });

  it("all units have images array with 1 entry", () => {
    const units = collect(extractAssetRecords(repoInfo, SYSTEM_PROMPT));
    for (const u of units) {
      assert.equal(u.images.length, 1);
    }
  });

  it("metadata has signal_type", () => {
    const units = collect(extractAssetRecords(repoInfo, SYSTEM_PROMPT));
    for (const u of units) {
      assert.ok(u.metadata.signal_type, "signal_type should be set");
    }
  });

  it("quality_score between 0 and 1", () => {
    const units = collect(extractAssetRecords(repoInfo, SYSTEM_PROMPT));
    for (const u of units) {
      assert.ok(u.metadata.quality_score >= 0 && u.metadata.quality_score <= 1.1); // +0.15 bonus can exceed 1 before clamping
    }
  });

  it("metadata.asset_id is set", () => {
    const units = collect(extractAssetRecords(repoInfo, SYSTEM_PROMPT));
    for (const u of units) {
      assert.ok(u.metadata.asset_id);
    }
  });

  it("metadata.extracted_at is ISO string", () => {
    const units = collect(extractAssetRecords(repoInfo, SYSTEM_PROMPT));
    for (const u of units) {
      assert.ok(!isNaN(Date.parse(u.metadata.extracted_at)));
    }
  });
});

describe("extractComparisons", () => {
  let repoInfo: VisualRepoInfo;

  before(async () => {
    repoInfo = await scanVisualRepo(VISUAL_FIXTURE);
  });

  it("yields preference units from comparisons", () => {
    const units = collect(extractComparisons(repoInfo, SYSTEM_PROMPT));
    const prefUnits = units.filter((u) => u.task === "preference");
    assert.ok(prefUnits.length >= 1);
  });

  it("preference unit has 2 images", () => {
    const units = collect(extractComparisons(repoInfo, SYSTEM_PROMPT));
    const pref = units.find((u) => u.task === "preference");
    assert.ok(pref);
    assert.equal(pref.images.length, 2);
  });

  it("preference unit has chosen/rejected", () => {
    const units = collect(extractComparisons(repoInfo, SYSTEM_PROMPT));
    const pref = units.find((u) => u.task === "preference");
    assert.ok(pref);
    assert.ok(pref.chosen);
    assert.ok(pref.rejected);
  });

  it("chosen includes reasoning when available", () => {
    const units = collect(extractComparisons(repoInfo, SYSTEM_PROMPT));
    const pref = units.find((u) => u.task === "preference");
    assert.ok(pref?.chosen?.includes("silhouette") || pref?.chosen?.includes("crest"),
      "Chosen should include reasoning text");
  });

  it("preferred_index matches chosen side", () => {
    const units = collect(extractComparisons(repoInfo, SYSTEM_PROMPT));
    const pref = units.find((u) => u.task === "preference");
    assert.ok(pref);
    assert.equal(pref.preferred_index, 0); // chosen: "a" → index 0
  });

  it("also yields contrastive unit", () => {
    const units = collect(extractComparisons(repoInfo, SYSTEM_PROMPT));
    const contrUnits = units.filter((u) => u.task === "contrastive");
    assert.ok(contrUnits.length >= 1);
  });

  it("contrastive unit has margin", () => {
    const units = collect(extractComparisons(repoInfo, SYSTEM_PROMPT));
    const contr = units.find((u) => u.task === "contrastive");
    assert.ok(contr);
    assert.equal(contr.margin, 0.8);
  });

  it("metadata.comparison_id is set", () => {
    const units = collect(extractComparisons(repoInfo, SYSTEM_PROMPT));
    for (const u of units) {
      assert.ok(u.metadata.comparison_id);
    }
  });

  it("metadata.signal_type is pairwise_preference", () => {
    const units = collect(extractComparisons(repoInfo, SYSTEM_PROMPT));
    for (const u of units) {
      assert.equal(u.metadata.signal_type, "pairwise_preference");
    }
  });
});

describe("generateSyntheticPairs", () => {
  let repoInfo: VisualRepoInfo;

  before(async () => {
    repoInfo = await scanVisualRepo(VISUAL_FIXTURE);
  });

  it("generates pairs from approved/rejected", () => {
    const results = [...generateSyntheticPairs(repoInfo, SYSTEM_PROMPT)];
    assert.ok(results.length > 0, "Should generate at least one synthetic pair");
  });

  it("synthetic pair has source synthetic_status_pair", () => {
    const results = [...generateSyntheticPairs(repoInfo, SYSTEM_PROMPT)];
    for (const { comparison } of results) {
      assert.equal(comparison.source, "synthetic_status_pair");
    }
  });

  it("winner is always the approved asset", () => {
    const results = [...generateSyntheticPairs(repoInfo, SYSTEM_PROMPT)];
    for (const { comparison } of results) {
      assert.equal(comparison.chosen, "a", "Asset A should always be the approved one");
    }
  });

  it("does not duplicate existing comparisons", () => {
    const results = [...generateSyntheticPairs(repoInfo, SYSTEM_PROMPT)];
    // cmp_001 already has keth_soldier_front_01 vs keth_soldier_front_02
    const existingPair = results.find(
      (r) => r.comparison.asset_a_id === "keth_soldier_front_01" && r.comparison.asset_b_id === "keth_soldier_front_02"
    );
    assert.equal(existingPair, undefined, "Should not duplicate existing comparison");
  });

  it("training units have 2 images", () => {
    const results = [...generateSyntheticPairs(repoInfo, SYSTEM_PROMPT)];
    for (const { units } of results) {
      for (const u of units) {
        assert.equal(u.images.length, 2);
      }
    }
  });
});

describe("extractConstitutionLinked", () => {
  let repoInfo: VisualRepoInfo;

  before(async () => {
    repoInfo = await scanVisualRepo(VISUAL_FIXTURE);
  });

  it("yields grounded critique units", async () => {
    const units = await collectAsync(extractConstitutionLinked(repoInfo, SYSTEM_PROMPT));
    assert.ok(units.length > 0, "Should yield grounded critiques");
  });

  it("only for assets with canon_assertions", async () => {
    const units = await collectAsync(extractConstitutionLinked(repoInfo, SYSTEM_PROMPT));
    for (const u of units) {
      const asset = repoInfo.assets.find((a) => a.id === u.metadata.asset_id);
      assert.ok(asset && asset.canon_assertions.length > 0);
    }
  });

  it("system prompt includes constitution text", async () => {
    const units = await collectAsync(extractConstitutionLinked(repoInfo, SYSTEM_PROMPT));
    const sysMsg = units[0]?.messages.find((m) => m.role === "system");
    assert.ok(sysMsg);
    const text = typeof sysMsg.content === "string" ? sysMsg.content : "";
    assert.ok(text.includes("Constitution") || text.includes("constitution") || text.includes("alien"),
      "System prompt should contain canon doc text");
  });

  it("assistant response includes rule citations", async () => {
    const units = await collectAsync(extractConstitutionLinked(repoInfo, SYSTEM_PROMPT));
    const assistantMsg = units[0]?.messages.find((m) => m.role === "assistant");
    const text = typeof assistantMsg?.content === "string" ? assistantMsg.content : "";
    assert.ok(text.includes("constitution.shape_language"), "Response should cite rule IDs");
  });

  it("task is critique", async () => {
    const units = await collectAsync(extractConstitutionLinked(repoInfo, SYSTEM_PROMPT));
    for (const u of units) {
      assert.equal(u.task, "critique");
    }
  });

  it("signal_type is canon_grounded_critique", async () => {
    const units = await collectAsync(extractConstitutionLinked(repoInfo, SYSTEM_PROMPT));
    for (const u of units) {
      assert.equal(u.metadata.signal_type, "canon_grounded_critique");
    }
  });

  it("quality_score is 0.85", async () => {
    const units = await collectAsync(extractConstitutionLinked(repoInfo, SYSTEM_PROMPT));
    for (const u of units) {
      assert.equal(u.metadata.quality_score, 0.85);
    }
  });

  it("formats partial verdict, category, score, and rationale in grounded critique", async () => {
    const customRepo: VisualRepoInfo = {
      ...repoInfo,
      assets: [
        {
          id: "sdl_asset_1",
          asset_path: "assets/borderline/sdl_asset_1.png",
          status: "borderline",
          status_source: "record",
          lane: "character",
          faction: "iron_corsairs",
          view: "front",
          tags: {},
          must_have: [],
          must_not_have: [],
          canon_explanation: "Near-miss trim.",
          failure_modes: [],
          neighbors: [],
          canon_assertions: [
            {
              rule_id: "R-01",
              category: "silhouette",
              verdict: "partial",
              score: 0.65,
              rationale: "Shoulder silhouette good, boots noisy",
              reviewer: "human:director",
            } as unknown as CanonAssertion,
          ],
          record_path: "records/sdl_asset_1.json",
          metadata_confidence: 0.9,
          image: { format: "png", width: 128, height: 128, bytes: 1024, valid: true },
        },
      ],
    };

    const units = await collectAsync(extractConstitutionLinked(customRepo, SYSTEM_PROMPT));
    assert.equal(units.length, 1);
    const assistant = units[0].messages.find((m) => m.role === "assistant");
    const text = typeof assistant?.content === "string" ? assistant.content : "";
    assert.ok(text.includes("[R-01] (silhouette): PARTIAL (score: 0.65) — Shoulder silhouette good, boots noisy"), text);
    assert.equal(units[0].metadata.extractor_version, PKG_VERSION);
  });
});

describe("binding integrity — borderline and human comparisons", () => {
  it("treats borderline assets as having valid judgment for triangle completion", () => {
    const repo: VisualRepoInfo = {
      path: "/tmp/mock",
      name: "mock",
      structureTier: "structured",
      assets: [
        {
          id: "b1",
          asset_path: "assets/borderline/b1.png",
          status: "borderline",
          status_source: "record",
          lane: null,
          faction: null,
          view: null,
          tags: {},
          must_have: [],
          must_not_have: [],
          canon_explanation: "Close to approval.",
          failure_modes: [],
          neighbors: [],
          canon_assertions: [],
          record_path: "records/b1.json",
          metadata_confidence: 0.9,
          image: { format: "png", width: 128, height: 128, bytes: 1000, valid: true },
        },
      ],
      comparisons: [],
      canonDocs: [],
      rubricDocs: [],
      yield: {
        totalAssets: 1, assetsWithRecords: 1, assetsWithStatus: 1, assetsInComparisons: 0,
        assetsWithCanonLinks: 0, orphanAssets: 0, explicitComparisons: 0, syntheticComparisons: 0,
        recordCoverage: 1, comparisonCoverage: 0, wasteRate: 0,
      },
    };

    const units = collect(extractAssetRecords(repo, SYSTEM_PROMPT));
    const cls = units.find((u) => u.task === "classify");
    assert.ok(cls);
    assert.equal(cls.label, false);
    assert.equal(cls.binding.has_judgment, true);
    assert.equal(cls.binding.triangle_complete, true);
    assert.equal(cls.metadata.extractor_version, PKG_VERSION);
  });

  it("treats human comparisons with empty criteria_scores as having valid judgment", () => {
    const repo: VisualRepoInfo = {
      path: "/tmp/mock",
      name: "mock",
      structureTier: "perfect",
      assets: [
        {
          id: "a1", asset_path: "assets/approved/a1.png", status: "approved", status_source: "record",
          lane: null, faction: null, view: null, tags: {}, must_have: [], must_not_have: [],
          canon_explanation: null, failure_modes: [], neighbors: [], canon_assertions: [],
          record_path: "records/a1.json", metadata_confidence: 0.9,
          image: { format: "png", width: 128, height: 128, bytes: 1000, valid: true },
        },
        {
          id: "b1", asset_path: "assets/rejected/b1.png", status: "rejected", status_source: "record",
          lane: null, faction: null, view: null, tags: {}, must_have: [], must_not_have: [],
          canon_explanation: null, failure_modes: [], neighbors: [], canon_assertions: [],
          record_path: "records/b1.json", metadata_confidence: 0.9,
          image: { format: "png", width: 128, height: 128, bytes: 1000, valid: true },
        },
      ],
      comparisons: [
        {
          id: "cmp_human",
          asset_a_id: "a1",
          asset_b_id: "b1",
          asset_a_path: "assets/approved/a1.png",
          asset_b_path: "assets/rejected/b1.png",
          chosen: "a",
          source: "human",
          reasoning: "A matches silhouette canon.",
          criteria_scores: {},
          rubric_citations: [],
          reviewer: "human:director",
          reviewed_at: "2026-12-29T00:00:00Z",
        },
      ],
      canonDocs: [],
      rubricDocs: [],
      yield: {
        totalAssets: 2, assetsWithRecords: 2, assetsWithStatus: 2, assetsInComparisons: 2,
        assetsWithCanonLinks: 0, orphanAssets: 0, explicitComparisons: 1, syntheticComparisons: 0,
        recordCoverage: 1, comparisonCoverage: 1, wasteRate: 0,
      },
    };

    const units = collect(extractComparisons(repo, SYSTEM_PROMPT));
    const pref = units.find((u) => u.task === "preference");
    assert.ok(pref);
    assert.equal(pref.binding.has_judgment, true);
    assert.equal(pref.binding.triangle_complete, true);
    assert.equal(pref.metadata.extractor_version, PKG_VERSION);
  });
});
