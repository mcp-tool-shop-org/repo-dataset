/** Structural validation — JSONL parsing, schema, encoding checks */

import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

export interface StructuralResult {
  pass: boolean;
  totalLines: number;
  validLines: number;
  emptyFields: number;
  encodingErrors: number;
  truncatedLines: number;
  oversizedLines: number;
}

export async function validateStructural(jsonlPath: string): Promise<StructuralResult> {
  const rl = createInterface({ input: createReadStream(jsonlPath, "utf-8"), crlfDelay: Infinity });

  let totalLines = 0;
  let validLines = 0;
  let emptyFields = 0;
  let encodingErrors = 0;
  let truncatedLines = 0;
  let oversizedLines = 0;

  for await (const line of rl) {
    if (!line.trim()) continue;
    totalLines++;

    // Check for encoding issues (null bytes, control chars)
    if (/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(line)) {
      encodingErrors++;
      continue;
    }

    // Check for oversized lines (>500KB = likely a file that wasn't chunked)
    if (line.length > 500_000) {
      oversizedLines++;
      continue;
    }

    // Parse JSON (must be a non-null plain object)
    let parsed: Record<string, unknown>;
    try {
      const raw: unknown = JSON.parse(line);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        continue;
      }
      parsed = raw as Record<string, unknown>;
      validLines++;
    } catch {
      continue;
    }

    // Check for required fields based on format
    if ("instruction" in parsed) {
      // Alpaca/instruction format
      const instr = typeof parsed.instruction === "string" ? parsed.instruction.trim() : "";
      const input = typeof parsed.input === "string" ? parsed.input.trim() : "";
      const output = typeof parsed.output === "string" ? parsed.output.trim() : "";
      if (!instr && !input) emptyFields++;
      if (!output && !input) emptyFields++;
    } else if ("text" in parsed) {
      // Completion/raw format
      if (typeof parsed.text !== "string" || parsed.text.trim() === "") emptyFields++;
    } else if ("messages" in parsed) {
      // OpenAI format
      if (!Array.isArray(parsed.messages) || parsed.messages.length === 0) emptyFields++;
    } else if ("conversations" in parsed) {
      // ShareGPT format
      if (!Array.isArray(parsed.conversations) || parsed.conversations.length === 0) emptyFields++;
    }

    // Truncation detection (ends mid-word without punctuation)
    const textContent = typeof parsed.text === "string"
      ? parsed.text
      : typeof parsed.output === "string"
        ? parsed.output
        : "";
    if (textContent.length > 50 && /\w$/.test(textContent) && !/[.!?;:}\])"'`]$/.test(textContent)) {
      truncatedLines++;
    }
  }

  const emptyPct = totalLines > 0 ? emptyFields / totalLines : 0;
  const pass = validLines === totalLines && emptyPct < 0.05 && encodingErrors === 0;

  return { pass, totalLines, validLines, emptyFields, encodingErrors, truncatedLines, oversizedLines };
}
