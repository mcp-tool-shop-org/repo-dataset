/** Validate command — reads JSONL, runs all validation tiers, outputs report */

import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { validateStructural, type StructuralResult } from "./structural.js";
import { validateDistribution, type DistributionResult, type ParsedPair } from "./distribution.js";
import { validateContent, type ContentResult } from "./content.js";
import { validateContamination, extractRecordText, type ContaminationResult } from "./contamination.js";
import { computeScore, type ValidationScore } from "./scoring.js";
import { estimateTokens } from "../pipeline/tokens.js";

export interface ValidationReport {
  totalPairs: number;
  totalTokens: number;
  structural: StructuralResult;
  distribution: DistributionResult;
  content: ContentResult;
  contamination: ContaminationResult;
  scoring: ValidationScore;
}

export async function runValidation(jsonlPath: string): Promise<ValidationReport> {
  // Step 1: Structural check
  const structural = await validateStructural(jsonlPath);

  // Step 2: Parse all pairs for distribution + content checks
  const pairs: ParsedPair[] = [];
  const files = new Set<string>();

  const rl = createInterface({ input: createReadStream(jsonlPath, "utf-8"), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const obj = parsed as Record<string, unknown>;
      const fullText = extractRecordText(obj);
      const text = typeof obj.text === "string"
        ? obj.text
        : typeof obj.output === "string"
          ? obj.output
          : typeof obj.response === "string"
            ? obj.response
            : typeof obj.completion === "string"
              ? obj.completion
              : fullText;
      const instruction = typeof obj.instruction === "string"
        ? obj.instruction
        : typeof obj.prompt === "string"
          ? obj.prompt
          : typeof obj.query === "string"
            ? obj.query
            : "";
      const meta = obj.metadata && typeof obj.metadata === "object" && !Array.isArray(obj.metadata)
        ? (obj.metadata as Record<string, unknown>)
        : undefined;
      const rawTokens = meta?.tokens;
      const tokens = typeof rawTokens === "number" && Number.isFinite(rawTokens) && rawTokens >= 0
        ? rawTokens
        : estimateTokens(fullText || text || instruction);
      const source = typeof meta?.source === "string" && meta.source ? meta.source : "unknown";
      const signalType = typeof meta?.signal_type === "string" && meta.signal_type ? meta.signal_type : null;
      const file = typeof meta?.file === "string" && meta.file ? meta.file : undefined;

      pairs.push({ tokens, source, signalType, text, instruction, fullText });
      if (file) files.add(file);
    } catch {
      // Skip unparseable lines (already counted in structural)
    }
  }

  // Step 3: Distribution validation
  const distribution = validateDistribution(pairs);

  // Step 4: Content validation
  const content = validateContent(pairs, files);

  // Step 5: Contamination validation
  const contamination = validateContamination(pairs);

  // Step 6: Scoring (includes contamination penalty)
  const totalTokens = pairs.reduce((sum, p) => sum + p.tokens, 0);
  const scoring = computeScore(structural, distribution, content, pairs.length, contamination);

  return {
    totalPairs: pairs.length,
    totalTokens,
    structural,
    distribution,
    content,
    contamination,
    scoring,
  };
}
