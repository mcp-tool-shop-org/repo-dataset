#!/usr/bin/env node

/** repo-dataset CLI — convert repos to LLM training data */

import { readFileSync, createReadStream, createWriteStream } from "node:fs";
import { resolve, dirname, join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { stat, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { runPipeline, inspectPipeline } from "./pipeline/runner.js";
import { isGitRepo } from "./discovery/git.js";
import { isValidFormat, getAllFormats } from "./formatters/registry.js";
import { isValidExtractor, getAllExtractorNames } from "./extractors/registry.js";
import { getAutoBalanceConfig } from "./pipeline/balance.js";
import { runValidation } from "./validate/report.js";
import { validateContamination, extractRecordText } from "./validate/contamination.js";
import { runVisualPipeline, inspectVisualPipeline } from "./visual/runner.js";
import { isValidVisualFormat, getAllVisualFormats } from "./visual/formatters.js";
import { isHoldoutSplit, normalizeSplitName } from "./visual/splits.js";
import { RepoDatasetError, ErrorCodes } from "./errors.js";
import type { PipelineConfig, OutputFormat, ExtractorName, BalanceConfig, VisualPipelineConfig, VisualOutputFormat, VisualExtractorName } from "./types.js";

const exec = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(__dirname, "..");
let PKG: { version: string; name: string; description: string };
try {
  PKG = JSON.parse(readFileSync(join(PKG_ROOT, "package.json"), "utf8"));
} catch {
  PKG = { version: "unknown", name: "@mcptoolshop/repo-dataset", description: "" };
}

// ── Colors ──
const BOLD = "\x1b[1m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const CYAN = "\x1b[36m";
const DIM = "\x1b[2m";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";

function log(msg: string) { console.log(msg); }
function ok(msg: string) { log(`${GREEN}\u2713${RESET} ${msg}`); }
function warn(msg: string) { log(`${YELLOW}\u26A0${RESET} ${msg}`); }

function fail(code: string, message: string, hint: string): never {
  if (hasFlag(process.argv.slice(2), "json")) {
    console.error(JSON.stringify({ code, message, hint }));
  } else {
    console.error(`${RED}Error [${code}]:${RESET} ${message}`);
    console.error(`${DIM}Hint: ${hint}${RESET}`);
  }
  process.exit(1);
}

// ── Arg parsing ──
const BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  "json",
  "auto-balance",
  "include-metadata",
  "pipe-to-backpropagate",
  "validate",
  "stdout",
  "help",
  "version",
  "embed",
  "allow-incomplete",
  "no-copy-images",
  "no-synthetic",
]);

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(`--${flag}`);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const prefix = `--${flag}=`;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    if (a.startsWith(prefix)) return a.slice(prefix.length);
    if (a === `--${flag}`) {
      if (i + 1 < args.length && !args[i + 1].startsWith("--")) {
        return args[i + 1];
      }
      return undefined;
    }
  }
  return undefined;
}

function positionalArgs(args: string[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      result.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const hasEquals = arg.includes("=");
      const flagName = hasEquals ? arg.slice(2, arg.indexOf("=")) : arg.slice(2);
      if (!hasEquals && !BOOLEAN_FLAGS.has(flagName) && i + 1 < args.length && !args[i + 1].startsWith("--")) {
        i++;
      }
    } else if (arg === "-h" || arg === "-V") {
      continue;
    } else {
      result.push(arg);
    }
  }
  return result;
}

/** Find the actual index of the Nth positional arg in the original args array */
function findPositionalIndex(args: string[], n: number): number {
  let count = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      const idx = i + 1 + (n - count);
      return idx < args.length ? idx : -1;
    }
    if (arg.startsWith("--")) {
      const hasEquals = arg.includes("=");
      const flagName = hasEquals ? arg.slice(2, arg.indexOf("=")) : arg.slice(2);
      if (!hasEquals && !BOOLEAN_FLAGS.has(flagName) && i + 1 < args.length && !args[i + 1].startsWith("--")) {
        i++;
      }
    } else if (arg === "-h" || arg === "-V") {
      continue;
    } else {
      if (count === n) return i;
      count++;
    }
  }
  return -1;
}

// ── Repo name detection ──
async function detectRepoName(repoPath: string): Promise<string> {
  try {
    const { stdout } = await exec("git", ["remote", "get-url", "origin"], { cwd: repoPath });
    const url = stdout.trim();
    // Extract org/name from https or ssh URL
    const match = url.match(/[:/]([^/]+\/[^/.]+)(?:\.git)?$/);
    if (match) return match[1];
  } catch { /* no remote */ }
  return basename(repoPath);
}

// ── Commands ──
async function cmdGenerate(args: string[]): Promise<void> {
  const positional = positionalArgs(args);
  const repoPath = positional[0];

  if (!repoPath) {
    fail(ErrorCodes.REPO_NOT_FOUND, "No repository path provided", "Usage: repo-dataset generate <path> [--format alpaca]");
  }

  const resolved = resolve(repoPath);
  try { await stat(resolved); } catch {
    fail(ErrorCodes.REPO_NOT_FOUND, `Path not found: ${resolved}`, "Provide a valid path to a git repository");
  }

  if (!(await isGitRepo(resolved))) {
    fail(ErrorCodes.NOT_A_GIT_REPO, `Not a git repository: ${resolved}`, "The path must be a git repository");
  }

  const config = await buildConfig(resolved, args);

  // --stdout / --output -: write JSONL to stdout instead of a file
  const stdoutMode = hasFlag(args, "stdout") || getFlagValue(args, "output") === "-";
  let tempDir: string | null = null;
  if (stdoutMode) {
    tempDir = await mkdtemp(join(tmpdir(), "repo-dataset-"));
    config.outputDir = tempDir;
  }

  // In stdout mode, redirect all progress output to stderr
  const logFn = stdoutMode ? (msg: string) => console.error(msg) : log;
  const okFn = stdoutMode ? (msg: string) => console.error(`${GREEN}\u2713${RESET} ${msg}`) : ok;
  const warnFn = stdoutMode ? (msg: string) => console.error(`${YELLOW}\u26A0${RESET} ${msg}`) : warn;

  if (!config.json) {
    logFn(`${BOLD}repo-dataset${RESET} v${PKG.version} generating training data...`);
    logFn(`${DIM}Repository: ${config.repoName}${RESET}`);
    logFn(`${DIM}Format: ${config.format} | Extractors: ${config.extractors.join(", ")}${RESET}`);
    if (config.balance) logFn(`${DIM}Balance: ${formatRatios(config.balance.ratios)}${RESET}`);
    logFn("");
  }

  const result = await runPipeline(config);

  // --validate: run validation on output file after generation
  const wantValidate = hasFlag(args, "validate");
  let validationReport: import("./validate/report.js").ValidationReport | null = null;
  if (wantValidate && result.outputPath && result.outputPath !== "(dry run)") {
    validationReport = await runValidation(result.outputPath);
    if (!validationReport.structural.pass || !validationReport.contamination.pass) {
      process.exitCode = 1;
    }
  }

  if (config.json) {
    const base = wantValidate && validationReport
      ? { ...result, validation: validationReport }
      : result;
    // In stdout mode, JSON summary goes to stderr; stdout is reserved for JSONL
    (stdoutMode ? console.error : console.log)(JSON.stringify(base, null, 2));
  } else {
    okFn(`Files scanned: ${result.totalFiles}`);
    okFn(`Pairs extracted: ${result.pairsExtracted}`);
    okFn(`After quality filter: ${result.pairsAfterFilter}`);
    okFn(`Duplicates removed: ${result.duplicatesRemoved}`);
    if (config.balance) okFn(`After balance: ${result.pairsAfterBalance}`);
    okFn(`Total tokens: ~${result.totalTokens.toLocaleString()}`);
    okFn(`Trainability: ${result.trainability}`);
    logFn("");

    logFn(`${CYAN}By extractor:${RESET}`);
    for (const [name, stats] of Object.entries(result.byExtractor)) {
      logFn(`  ${name.padEnd(10)} ${String(stats.pairs).padStart(4)} pairs  ${String(stats.pct).padStart(3)}%  quality: ${stats.avgQuality}`);
    }

    if (result.warnings.length > 0) {
      logFn("");
      for (const w of result.warnings) warnFn(w);
    }

    logFn("");
    okFn(`Output: ${stdoutMode ? "(stdout)" : result.outputPath}`);
    if (result.manifestPath) okFn(`Manifest: ${result.manifestPath}`);

    if (config.pipeToBackpropagate) {
      logFn("");
      const steps = Math.ceil(result.pairsAfterBalance * 3 / 4);
      const manifestArg = result.manifestPath ? ` --manifest ${result.manifestPath}` : "";
      logFn(`${YELLOW}Run fine-tuning:${RESET}`);
      logFn(`  backprop train --data ${result.outputPath} --format ${config.format} --steps ${steps}${manifestArg}`);

      // Detect if backpropagate is installed
      try {
        const which = process.platform === "win32" ? "where" : "which";
        await exec(which, ["backprop"]);
        logFn(`${GREEN}\u2713${RESET} backpropagate detected \u2014 run the above command to start training`);
      } catch {
        logFn(`${DIM}Install backpropagate: npm i -g @mcptoolshop/backpropagate${RESET}`);
      }
    }

    if (validationReport) {
      logFn("");
      const s = validationReport.scoring;
      const vIcon = validationReport.structural.pass ? `${GREEN}PASS${RESET}` : `${RED}FAIL${RESET}`;
      const cIcon = validationReport.contamination.pass ? `${GREEN}PASS${RESET}` : `${RED}FAIL${RESET}`;
      console.error(`${CYAN}Validation:${RESET} ${s.score}/100 (${s.grade}) | Structural: ${vIcon} | Contamination: ${cIcon} (${validationReport.contamination.totalFindings} findings) | Trainability: ${s.trainability}`);
    }
  }

  // In stdout mode, stream the JSONL file to stdout
  if (stdoutMode && result.outputPath && result.outputPath !== "(dry run)") {
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(result.outputPath, "utf-8");
      stream.pipe(process.stdout);
      stream.on("end", resolve);
      stream.on("error", reject);
    });
  }
}

async function cmdInspect(args: string[]): Promise<void> {
  const positional = positionalArgs(args);
  const repoPath = positional[0];

  if (!repoPath) {
    fail(ErrorCodes.REPO_NOT_FOUND, "No repository path provided", "Usage: repo-dataset inspect <path>");
  }

  const resolved = resolve(repoPath);
  try { await stat(resolved); } catch {
    fail(ErrorCodes.REPO_NOT_FOUND, `Path not found: ${resolved}`, "Provide a valid path");
  }

  if (!(await isGitRepo(resolved))) {
    fail(ErrorCodes.NOT_A_GIT_REPO, `Not a git repository: ${resolved}`, "The path must be a git repository");
  }

  const config = await buildConfig(resolved, args);

  if (!config.json) {
    log(`${BOLD}repo-dataset${RESET} v${PKG.version} inspecting (dry run)...`);
    log("");
  }

  const result = await inspectPipeline(config);

  if (config.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    log(`  ${CYAN}Repository:${RESET} ${config.repoName} (${result.totalFiles} files)`);
    log("");
    log(`  ${CYAN}Signal Distribution:${RESET}`);
    log(`  ${"source".padEnd(10)} ${"pairs".padStart(5)}  ${"tokens".padStart(7)}  ${"share".padStart(5)}  ${"quality".padStart(7)}`);
    log(`  ${"─".repeat(48)}`);
    for (const [name, stats] of Object.entries(result.byExtractor)) {
      log(`  ${name.padEnd(10)} ${String(stats.pairs).padStart(5)}  ${String(stats.tokens).padStart(7)}  ${(stats.pct + "%").padStart(5)}  ${String(stats.avgQuality).padStart(7)}`);
    }
    log(`  ${"─".repeat(48)}`);
    log(`  ${"total".padEnd(10)} ${String(result.pairsAfterBalance).padStart(5)}  ${String(result.totalTokens).padStart(7)}`);
    log("");

    if (result.warnings.length > 0) {
      log(`  ${CYAN}Warnings:${RESET}`);
      for (const w of result.warnings) log(`  ${YELLOW}\u26A0${RESET} ${w}`);
      log("");
    }

    log(`  ${CYAN}Trainability:${RESET} ${result.trainability.toUpperCase()}`);

    if (!config.balance) {
      log("");
      log(`  ${DIM}Tip: use --auto-balance to control signal mix${RESET}`);
    }
  }
}

async function cmdValidate(args: string[]): Promise<void> {
  const positional = positionalArgs(args);
  const jsonlPath = positional[0];

  if (!jsonlPath) {
    fail("MISSING_PATH", "No JSONL file path provided", "Usage: repo-dataset validate <path-to-dataset.jsonl>");
  }

  const resolved = resolve(jsonlPath);
  try { await stat(resolved); } catch {
    fail("FILE_NOT_FOUND", `File not found: ${resolved}`, "Provide a valid path to a .jsonl file");
  }

  if (!resolved.endsWith(".jsonl")) {
    fail("INVALID_FILE", "Expected a .jsonl file", "The validate command reads generated dataset.jsonl files");
  }

  const report = await runValidation(resolved);
  const passed = report.structural.pass && report.contamination.pass;
  if (!passed) {
    process.exitCode = 1;
  }

  if (hasFlag(args, "json")) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  log(`${BOLD}DATASET QUALITY REPORT${RESET}`);
  log("═".repeat(52));
  log("");
  log(`  Pairs: ${report.totalPairs}  |  Tokens: ~${report.totalTokens.toLocaleString()}`);
  log("");

  // Structural
  const sIcon = report.structural.pass ? `${GREEN}PASS${RESET}` : `${RED}FAIL${RESET}`;
  log(`${CYAN}STRUCTURAL INTEGRITY${RESET}                      ${sIcon}`);
  log(`  JSONL validity .............. ${report.structural.validLines}/${report.structural.totalLines}`);
  log(`  Empty fields ................ ${report.structural.emptyFields}`);
  log(`  Encoding errors ............. ${report.structural.encodingErrors}`);
  log("");

  // Distribution
  const dIcon = report.distribution.pass ? `${GREEN}PASS${RESET}` : `${YELLOW}WARN${RESET}`;
  log(`${CYAN}DISTRIBUTION HEALTH${RESET}                       ${dIcon}`);
  const ts = report.distribution.tokenStats;
  log(`  Token length (mean/med/std) . ${ts.mean} / ${ts.median} / ${ts.stddev}`);
  log(`  Length CV ................... ${ts.cv}`);
  log(`  Percentiles: P10=${ts.p10}  P50=${ts.p50}  P90=${ts.p90}`);
  log(`  Source entropy .............. ${report.distribution.sourceEntropy} / ${report.distribution.sourceEntropyMax}`);
  if (report.distribution.dominantSource) {
    warn(`Dominant source: ${report.distribution.dominantSource}`);
  }
  log("");

  // Content
  const cIcon = report.content.pass ? `${GREEN}PASS${RESET}` : `${YELLOW}WARN${RESET}`;
  log(`${CYAN}CONTENT QUALITY${RESET}                           ${cIcon}`);
  log(`  Exact duplicates ............ ${report.content.exactDuplicates}`);
  log(`  Near-duplicates (10-gram) ... ${report.content.nearDuplicatePct}%`);
  log(`  Vocabulary richness (TTR) ... ${report.content.vocabularyTTR}`);
  log(`  Instruction diversity ....... ${report.content.instructionDiversityPct}%`);
  log(`  Trivial pairs ............... ${report.content.trivialPairPct}%`);
  log(`  Unique source files ......... ${report.content.uniqueSourceFiles}`);
  log("");

  // Contamination
  const contIcon = report.contamination.pass ? `${GREEN}PASS${RESET}` : `${RED}FAIL${RESET}`;
  log(`${CYAN}CONTAMINATION${RESET}                             ${contIcon}`);
  log(`  Secrets found ............... ${report.contamination.secretCount}`);
  log(`  PII found ................... ${report.contamination.piiCount}`);
  log(`  Benchmark leaks ............. ${report.contamination.benchmarkCount}`);
  if (report.contamination.scorePenalty < 0) {
    log(`  Score penalty ............... ${report.contamination.scorePenalty}`);
  }
  if (report.contamination.findings.length > 0) {
    log("");
    log(`  ${YELLOW}Sample findings:${RESET}`);
    for (const f of report.contamination.findings.slice(0, 5)) {
      log(`  ${RED}[${f.type}]${RESET} ${f.name}: ${DIM}${f.line.slice(0, 80)}${RESET}`);
    }
    if (report.contamination.findings.length > 5) {
      log(`  ${DIM}...and ${report.contamination.findings.length - 5} more${RESET}`);
    }
  }
  log("");

  // Score
  log(`${CYAN}SCORE${RESET}  ${BOLD}${report.scoring.score}/100  Grade: ${report.scoring.grade}${RESET}`);
  log(`  Trainability: ${report.scoring.trainability}`);
  if (report.scoring.contaminationPenalty < 0) {
    log(`  ${RED}Contamination penalty: ${report.scoring.contaminationPenalty}${RESET}`);
  }
}

async function cmdVisualGenerate(args: string[]): Promise<void> {
  const positional = positionalArgs(args);
  const repoPath = positional[0];

  if (!repoPath) {
    fail("MISSING_PATH", "No repository path provided", "Usage: repo-dataset visual generate <path>");
  }

  const resolved = resolve(repoPath);
  try { await stat(resolved); } catch {
    fail(ErrorCodes.REPO_NOT_FOUND, `Path not found: ${resolved}`, "Provide a valid path to a visual repo");
  }

  const config = buildVisualConfig(resolved, args);

  if (!hasFlag(args, "json")) {
    log(`${BOLD}repo-dataset${RESET} v${PKG.version} visual generate...`);
    log(`${DIM}Repository: ${config.repoName} | Format: ${config.format}${RESET}`);
    log("");
  }

  const result = await runVisualPipeline(config);

  if (hasFlag(args, "json")) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    ok(`Structure: ${result.structureTier}`);
    ok(`Assets found: ${result.totalAssets}`);
    ok(`Records linked: ${result.yield.assetsWithRecords} (${Math.round(result.yield.recordCoverage * 100)}%)`);
    if (result.splitIsolation && (result.splitIsolation.splitsDetected.length > 0 || result.splitIsolation.excludedHoldoutAssets > 0)) {
      const iso = result.splitIsolation;
      ok(`Split isolation: active=${iso.activeSplit ?? "default"} | holdouts excluded=${iso.excludedHoldoutAssets} | other splits excluded=${iso.excludedSplitAssets}`);
    }
    log("");
    log(`${CYAN}Training units:${RESET}`);
    log(`  classification .... ${result.classificationPairs}`);
    log(`  preference ........ ${result.preferencePairs}`);
    log(`  critique .......... ${result.critiquePairs}`);
    log(`  total ............. ${result.totalTrainingUnits}`);
    log("");
    ok(`Trainability: ${result.trainability}`);

    if (result.warnings.length > 0) {
      log("");
      for (const w of result.warnings) warn(w);
    }

    log("");
    ok(`Output: ${result.outputPath}`);
    if (result.manifestPath) ok(`Manifest: ${result.manifestPath}`);
  }
}

async function cmdVisualInspect(args: string[]): Promise<void> {
  const positional = positionalArgs(args);
  const repoPath = positional[0];

  if (!repoPath) {
    fail("MISSING_PATH", "No path provided", "Usage: repo-dataset visual inspect <path>");
  }

  const resolved = resolve(repoPath);
  try { await stat(resolved); } catch {
    fail(ErrorCodes.REPO_NOT_FOUND, `Path not found: ${resolved}`, "Provide a valid path");
  }

  const config = buildVisualConfig(resolved, args);

  if (!hasFlag(args, "json")) {
    log(`${BOLD}repo-dataset${RESET} v${PKG.version} visual inspect (dry run)...`);
    log("");
  }

  const result = await inspectVisualPipeline(config);

  if (hasFlag(args, "json")) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    log(`  ${CYAN}Repository:${RESET} ${config.repoName} (${result.structureTier})`);
    log("");
    log(`  ${CYAN}Assets:${RESET}`);
    log(`  total found ............. ${result.totalAssets}`);
    log(`  with records ............ ${result.yield.assetsWithRecords}  (${Math.round(result.yield.recordCoverage * 100)}%)`);
    log(`  with status ............. ${result.yield.assetsWithStatus}`);
    log(`  in comparisons .......... ${result.yield.assetsInComparisons}`);
    log(`  with canon links ........ ${result.yield.assetsWithCanonLinks}`);
    log(`  orphan .................. ${result.yield.orphanAssets}  (${Math.round(result.yield.wasteRate * 100)}%)`);
    if (result.splitIsolation && (result.splitIsolation.splitsDetected.length > 0 || result.splitIsolation.excludedHoldoutAssets > 0)) {
      const iso = result.splitIsolation;
      log("");
      log(`  ${CYAN}Split isolation:${RESET}`);
      log(`  active split ............ ${iso.activeSplit ?? "default"}`);
      log(`  splits detected ......... ${iso.splitsDetected.join(", ") || "none"}`);
      log(`  holdouts excluded ....... ${iso.excludedHoldoutAssets}`);
      log(`  other splits excluded ... ${iso.excludedSplitAssets}`);
      log(`  cross-split comps drop .. ${iso.excludedCrossSplitComparisons}`);
    }
    log("");
    log(`  ${CYAN}Comparisons:${RESET}`);
    log(`  explicit (human) ........ ${result.yield.explicitComparisons}`);
    log(`  synthetic (from status) . ${result.yield.syntheticComparisons}`);
    log("");
    log(`  ${CYAN}Extraction yield:${RESET}`);
    log(`  classification pairs .... ${result.classificationPairs}`);
    log(`  preference pairs ........ ${result.preferencePairs}`);
    log(`  critique pairs .......... ${result.critiquePairs}`);
    log(`  total training units .... ${result.totalTrainingUnits}`);
    log("");
    log(`  ${CYAN}Trainability:${RESET} ${result.trainability.toUpperCase()}`);

    if (result.warnings.length > 0) {
      log("");
      for (const w of result.warnings) warn(w);
    }
  }
}

function hasTextInContent(content: unknown): boolean {
  if (typeof content === "string") return content.trim().length > 0;
  if (Array.isArray(content)) {
    return content.some((part) => {
      if (!part || typeof part !== "object" || Array.isArray(part)) return false;
      const p = part as Record<string, unknown>;
      return p.type === "text" && typeof p.text === "string" && p.text.trim().length > 0;
    });
  }
  return false;
}

function hasImageInContent(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some((part) => {
    if (!part || typeof part !== "object" || Array.isArray(part)) return false;
    const p = part as Record<string, unknown>;
    return p.type === "image" || p.type === "image_url";
  });
}

function hasNonEmptyTurnOrText(field: unknown): boolean {
  if (typeof field === "string") return field.trim().length > 0;
  if (Array.isArray(field)) {
    return field.some((item) => hasNonEmptyTurnOrText(item));
  }
  if (field && typeof field === "object") {
    const rec = field as Record<string, unknown>;
    if ("content" in rec && hasTextInContent(rec.content)) return true;
    if (typeof rec.value === "string" && rec.value.trim().length > 0) return true;
    if (typeof rec.text === "string" && rec.text.trim().length > 0) return true;
  }
  return false;
}

function inspectVisualRecord(obj: Record<string, unknown>): {
  task: string;
  hasExplicitBinding: boolean;
  hasImage: boolean;
  hasCanon: boolean;
  hasJudgment: boolean;
  triangleComplete: boolean;
} {
  const explicitBinding = obj.binding && typeof obj.binding === "object" && !Array.isArray(obj.binding)
    ? (obj.binding as Record<string, unknown>)
    : undefined;

  // Infer task when stripped by framework-native exporters
  let task: string;
  if (typeof obj.task === "string" && obj.task) {
    task = obj.task;
  } else if (
    (obj.chosen !== undefined && obj.rejected !== undefined) ||
    obj.rejected_response !== undefined
  ) {
    task = "preference";
  } else if (obj.positive_image !== undefined && obj.negative_image !== undefined) {
    task = "contrastive";
  } else if (obj.label !== undefined) {
    task = "classify";
  } else if (obj.scores !== undefined && typeof obj.scores === "object") {
    task = "pointwise";
  } else if (Array.isArray(obj.messages) || Array.isArray(obj.conversations) || typeof obj.query === "string") {
    task = "sft";
  } else {
    task = "unknown";
  }

  if (explicitBinding) {
    return {
      task,
      hasExplicitBinding: true,
      hasImage: Boolean(explicitBinding.has_image),
      hasCanon: Boolean(explicitBinding.has_canon),
      hasJudgment: Boolean(explicitBinding.has_judgment),
      triangleComplete: Boolean(explicitBinding.triangle_complete),
    };
  }

  // Infer image presence across all framework-native & legacy visual schemas
  const messages = Array.isArray(obj.messages) ? obj.messages : [];
  const promptArr = Array.isArray(obj.prompt) ? obj.prompt : [];
  const conversations = Array.isArray(obj.conversations) ? obj.conversations : [];

  const hasImage =
    (Array.isArray(obj.images) && obj.images.some((img) => typeof img === "string" && img.trim().length > 0)) ||
    (typeof obj.image === "string" && obj.image.trim().length > 0) ||
    (typeof obj.positive_image === "string" && obj.positive_image.trim().length > 0) ||
    messages.some((m) => m && typeof m === "object" && hasImageInContent((m as Record<string, unknown>).content)) ||
    promptArr.some((m) => m && typeof m === "object" && hasImageInContent((m as Record<string, unknown>).content));

  // Infer prompt/canon presence
  const hasCanon =
    hasNonEmptyTurnOrText(obj.prompt) ||
    (typeof obj.query === "string" && obj.query.trim().length > 0) ||
    messages.some((m) => {
      if (!m || typeof m !== "object" || Array.isArray(m)) return false;
      const rec = m as Record<string, unknown>;
      return (rec.role === "system" || rec.role === "user") && hasTextInContent(rec.content);
    }) ||
    conversations.some((c) => {
      if (!c || typeof c !== "object" || Array.isArray(c)) return false;
      const rec = c as Record<string, unknown>;
      return (rec.from === "human" || rec.from === "system" || rec.from === "user") &&
        typeof rec.value === "string" && rec.value.trim().length > 0;
    });

  // Infer judgment presence
  const hasJudgment =
    (hasNonEmptyTurnOrText(obj.chosen) && hasNonEmptyTurnOrText(obj.rejected)) ||
    (typeof obj.response === "string" && obj.response.trim().length > 0) ||
    (typeof obj.completion === "string" && obj.completion.trim().length > 0) ||
    obj.label !== undefined ||
    (obj.scores !== undefined && typeof obj.scores === "object" && obj.scores !== null) ||
    messages.some((m) => {
      if (!m || typeof m !== "object" || Array.isArray(m)) return false;
      const rec = m as Record<string, unknown>;
      return rec.role === "assistant" && hasTextInContent(rec.content);
    }) ||
    conversations.some((c) => {
      if (!c || typeof c !== "object" || Array.isArray(c)) return false;
      const rec = c as Record<string, unknown>;
      return (rec.from === "gpt" || rec.from === "assistant") &&
        typeof rec.value === "string" && rec.value.trim().length > 0;
    });

  return {
    task,
    hasExplicitBinding: false,
    hasImage,
    hasCanon,
    hasJudgment,
    triangleComplete: hasImage && hasCanon && hasJudgment,
  };
}

async function cmdVisualValidate(args: string[]): Promise<void> {
  const positional = positionalArgs(args);
  const jsonlPath = positional[0];

  if (!jsonlPath) {
    fail("MISSING_PATH", "No JSONL file path provided", "Usage: repo-dataset visual validate <path-to-dataset.jsonl>");
  }

  const resolved = resolve(jsonlPath);
  try { await stat(resolved); } catch {
    fail("FILE_NOT_FOUND", `File not found: ${resolved}`, "Provide a valid path to a .jsonl file");
  }

  // Read and parse JSONL
  const { readFile: rf } = await import("node:fs/promises");
  const content = await rf(resolved, "utf-8");
  const lines = content.trim().split("\n").filter((l) => l.trim());

  let validLines = 0;
  let invalidLines = 0;
  let triangleComplete = 0;
  let hasBindingField = 0;
  let inferredBindingCount = 0;
  let totalUnits = 0;
  const taskCountsMap = new Map<string, number>();
  const extractorCountsMap = new Map<string, number>();
  const contaminationPairs: Array<{ tokens: number; source: string; signalType: string; text: string; instruction: string; fullText: string }> = [];

  for (const line of lines) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        invalidLines++;
        continue;
      }
      const obj = parsed as Record<string, unknown>;
      validLines++;
      totalUnits++;

      const fullText = extractRecordText(obj);
      contaminationPairs.push({
        tokens: 0,
        source: "visual",
        signalType: "visual",
        text: fullText,
        instruction: "",
        fullText,
      });

      const meta = obj.metadata && typeof obj.metadata === "object" && !Array.isArray(obj.metadata)
        ? (obj.metadata as Record<string, unknown>)
        : undefined;
      if (typeof meta?.extractor === "string" && meta.extractor) {
        extractorCountsMap.set(meta.extractor, (extractorCountsMap.get(meta.extractor) ?? 0) + 1);
      }

      const inspected = inspectVisualRecord(obj);
      taskCountsMap.set(inspected.task, (taskCountsMap.get(inspected.task) ?? 0) + 1);

      if (inspected.hasExplicitBinding) {
        hasBindingField++;
      } else {
        inferredBindingCount++;
      }
      if (inspected.triangleComplete) {
        triangleComplete++;
      }
    } catch {
      invalidLines++;
    }
  }
  const taskCounts: Record<string, number> = Object.fromEntries(taskCountsMap);
  const extractorCounts: Record<string, number> = Object.fromEntries(extractorCountsMap);
  const contamination = validateContamination(contaminationPairs);

  const triangleRate = totalUnits > 0 ? Math.round((triangleComplete / totalUnits) * 100) : 0;
  const bindingRate = totalUnits > 0 ? Math.round((hasBindingField / totalUnits) * 100) : 0;
  const pass = validLines > 0 && invalidLines === 0 && contamination.pass;

  if (!pass) {
    process.exitCode = 1;
  }

  if (hasFlag(args, "json")) {
    console.log(JSON.stringify({
      file: resolved,
      pass,
      totalLines: lines.length,
      validLines,
      invalidLines,
      totalUnits,
      hasBindingField,
      inferredBindingCount,
      triangleComplete,
      triangleCompletionRate: triangleRate,
      contamination,
      taskCounts,
      extractorCounts,
    }, null, 2));
    return;
  }

  log(`${BOLD}VISUAL DATASET HEALTH REPORT${RESET}`);
  log("═".repeat(52));
  log("");
  log(`  File: ${resolved}`);
  log(`  Lines: ${lines.length}  |  Valid JSON: ${validLines}  |  Invalid: ${invalidLines}`);
  log(`  Contamination: ${contamination.pass ? `${GREEN}PASS${RESET}` : `${RED}FAIL${RESET} (${contamination.totalFindings} finding(s))`}`);
  log("");

  log(`${CYAN}BINDING INTEGRITY${RESET}`);
  log(`  Explicit binding field ...... ${hasBindingField}/${totalUnits} (${bindingRate}%)`);
  if (inferredBindingCount > 0) {
    log(`  Inferred (framework-native) . ${inferredBindingCount}/${totalUnits}`);
  }
  log(`  Triangle complete ........... ${triangleComplete}/${totalUnits} (${triangleRate}%)`);
  if (!pass) {
    warn(validLines === 0 ? "Dataset has no valid JSONL units" : `Found ${invalidLines} invalid JSONL line(s)`);
  } else if (triangleRate < 70) {
    warn("Low triangle completion — many units missing image/canon/judgment");
  } else if (triangleRate >= 90) {
    ok("Triangle completion ≥ 90%");
  }
  log("");

  log(`${CYAN}TASK DISTRIBUTION${RESET}`);
  for (const [task, count] of Object.entries(taskCounts)) {
    log(`  ${task.padEnd(18)} ${count}`);
  }
  log("");

  if (Object.keys(extractorCounts).length > 0) {
    log(`${CYAN}EXTRACTOR DISTRIBUTION${RESET}`);
    for (const [ext, count] of Object.entries(extractorCounts)) {
      log(`  ${ext.padEnd(18)} ${count}`);
    }
  }
}

function buildVisualConfig(repoPath: string, args: string[]): VisualPipelineConfig {
  const format = getFlagValue(args, "format") || "visual_universal";
  if (!isValidVisualFormat(format)) {
    fail("INVALID_FORMAT", `Invalid visual format: ${format}`, `Valid: ${getAllVisualFormats().join(", ")}`);
  }

  const extractorStr = getFlagValue(args, "extractors") || "asset_record,comparison,constitution";
  const VALID_VISUAL_EXTRACTORS: ReadonlySet<string> = new Set(["asset_record", "comparison", "constitution", "set_coherence"]);
  const extractors = extractorStr.split(",").map((s) => s.trim());
  for (const name of extractors) {
    if (!VALID_VISUAL_EXTRACTORS.has(name)) {
      fail(ErrorCodes.INVALID_EXTRACTOR, `Invalid visual extractor: ${name}`, `Valid: ${[...VALID_VISUAL_EXTRACTORS].join(", ")}`);
    }
  }

  const minQualityStr = getFlagValue(args, "min-quality");
  const minQuality = minQualityStr !== undefined
    ? parseFloatRate(minQualityStr, "min-quality")
    : undefined;

  const maxPerTaskStr = getFlagValue(args, "max-per-task");
  const maxPerTask = maxPerTaskStr !== undefined
    ? parseIntFlag(maxPerTaskStr, "max-per-task")
    : undefined;

  const minResolutionStr = getFlagValue(args, "min-resolution");
  const minResolution = minResolutionStr !== undefined
    ? parseIntFlag(minResolutionStr, "min-resolution")
    : undefined;

  const maxResolutionStr = getFlagValue(args, "max-resolution");
  const maxResolution = maxResolutionStr !== undefined
    ? parseIntFlag(maxResolutionStr, "max-resolution")
    : undefined;

  if (minResolution !== undefined && maxResolution !== undefined && minResolution > maxResolution) {
    fail("INVALID_FLAG", `--min-resolution (${minResolution}) cannot exceed --max-resolution (${maxResolution})`, "Ensure min-resolution <= max-resolution");
  }

  const seedStr = getFlagValue(args, "seed");
  const seed = seedStr !== undefined ? parseSeedFlag(seedStr) : undefined;

  const splitStr = getFlagValue(args, "split");
  let split: string | undefined;
  if (splitStr !== undefined) {
    const normalized = normalizeSplitName(splitStr);
    if (!normalized) {
      fail("INVALID_FLAG", `Invalid value for --split: "${splitStr}"`, "Provide a split name such as train, val, or test");
    }
    if (isHoldoutSplit(normalized)) {
      fail(
        "HOLDOUT_ISOLATION",
        `Cannot target sealed holdout split "${splitStr}"`,
        "Sealed holdouts are strictly isolated and cannot be exported into training datasets.",
      );
    }
    split = normalized;
  }

  const excludeSplitsStr = getFlagValue(args, "exclude-splits");
  const excludeSplits = excludeSplitsStr !== undefined
    ? excludeSplitsStr.split(",").map((s) => normalizeSplitName(s)).filter((s): s is string => s !== null)
    : undefined;

  return {
    repoPath,
    repoName: getFlagValue(args, "repo-name") || basename(repoPath),
    outputDir: getFlagValue(args, "output") || "./dataset-output",
    format: format as VisualOutputFormat,
    extractors: extractors as VisualExtractorName[],
    generateSyntheticPairs: !hasFlag(args, "no-synthetic"),
    json: hasFlag(args, "json"),
    embed: hasFlag(args, "embed"),
    allowIncomplete: hasFlag(args, "allow-incomplete"),
    copyImages: !hasFlag(args, "no-copy-images"),
    ...(minQuality !== undefined && { minQuality }),
    ...(maxPerTask !== undefined && { maxPerTask }),
    ...(minResolution !== undefined && { minResolution }),
    ...(maxResolution !== undefined && { maxResolution }),
    ...(seed !== undefined && { seed }),
    ...(split !== undefined && { split }),
    ...(excludeSplits !== undefined && excludeSplits.length > 0 && { excludeSplits }),
  };
}

async function cmdMerge(args: string[]): Promise<void> {
  const positional = positionalArgs(args);
  const outputPath = getFlagValue(args, "output");

  if (positional.length < 2) {
    fail("MISSING_ARGS", "At least 2 input files required", "Usage: repo-dataset merge file1.jsonl file2.jsonl --output merged.jsonl");
  }
  if (!outputPath) {
    fail("MISSING_FLAG", "No --output flag provided", "Usage: repo-dataset merge file1.jsonl file2.jsonl --output merged.jsonl");
  }

  const inputs = positional.map((p) => resolve(p));
  const resolvedOutput = resolve(outputPath);

  // Verify all input files exist
  for (const f of inputs) {
    try { await stat(f); } catch {
      fail("FILE_NOT_FOUND", `Input file not found: ${f}`, "Provide valid paths to .jsonl files");
    }
  }

  const seen = new Set<string>();
  let uniqueLines = 0;
  let dupeCount = 0;

  const out = createWriteStream(resolvedOutput, "utf-8");

  for (const inputFile of inputs) {
    const rl = createInterface({
      input: createReadStream(inputFile, "utf-8"),
      crlfDelay: Infinity,
    });
    for await (const line of rl) {
      if (!line.trim()) continue;
      const hash = createHash("sha256").update(line).digest("hex");
      if (seen.has(hash)) {
        dupeCount++;
      } else {
        seen.add(hash);
        out.write(line + "\n");
        uniqueLines++;
      }
    }
  }

  await new Promise<void>((resolve, reject) => {
    out.end(() => resolve());
    out.on("error", reject);
  });

  if (hasFlag(args, "json")) {
    console.log(JSON.stringify({
      output: resolvedOutput,
      inputFiles: inputs.length,
      uniqueLines,
      duplicatesRemoved: dupeCount,
    }, null, 2));
    return;
  }

  log(`Merged ${inputs.length} files → ${uniqueLines} unique pairs (${dupeCount} duplicates removed)`);
}

function cmdInfo(): void {
  log(`${BOLD}repo-dataset${RESET} v${PKG.version}`);
  log("");
  log(`${CYAN}Output formats:${RESET}`);
  log("  alpaca       Instruction/input/output (fine-tuning)");
  log("  sharegpt     Multi-turn conversations");
  log("  openai       OpenAI messages format");
  log("  chatml       ChatML <|im_start|>/<|im_end|> delimited");
  log("  raw          Text + metadata (pre-training / RAG)");
  log("  completion   Raw code as text (language modeling)");
  log("  fim          Fill-in-the-middle (StarCoder tokens)");
  log("");
  log(`${CYAN}Extractors:${RESET}`);
  log("  code         Function/class extraction with import context");
  log("  commits      Change explanation pairs from git history");
  log("  docs         Section-based pairs from markdown");
  log("  tests        Code-to-test generation pairs");
  log("  config       Structured config file pairs (package.json, CI, Docker, etc.)");
  log("");
  log(`${CYAN}Balance:${RESET}`);
  log("  --auto-balance             Sensible defaults (code:3,tests:2,commits:1,docs:1)");
  log("  --balance code:3,docs:1    Custom ratios");
  log("  --max-pairs docs:50        Hard cap per source");
  log("");
  log(`${CYAN}Visual formats (framework-native):${RESET}`);
  log("  trl               TRL / Unsloth (content-array, DPO/SFT)");
  log("  axolotl           Axolotl (content-array, path/base64)");
  log("  llava             LLaVA (inline <image> tokens, SFT only)");
  log("  llama_factory     LLaMA-Factory (ShareGPT + DPO)");
  log("  qwen2vl           Qwen2-VL / MS-Swift (query/response)");
  log("");
  log(`${CYAN}Visual formats (generic):${RESET}`);
  log("  visual_universal    Superset (inspection/debugging)");
  log("  visual_dpo          DPO preference pairs (chosen/rejected)");
  log("  visual_kto          KTO unpaired labels");
  log("  visual_contrastive  CLIP-style positive/negative pairs");
  log("  visual_pointwise    Per-asset quality scores");
  log("");
  log(`${CYAN}Visual extractors:${RESET}`);
  log("  asset_record    Image + structured record → classification, critique");
  log("  comparison      A vs B judgments → DPO preference pairs");
  log("  constitution    Asset + rubric → grounded critique with rule citations");
  log("  set_coherence   Grouped assets → coherence judgments");
  log("");
  log(`${CYAN}Visual flags:${RESET}`);
  log("  --embed                    Base64-encode images into JSONL");
  log("  --allow-incomplete         Keep units with incomplete triangle");
  log("  --no-copy-images           Don't copy images to output folder");
  log("  --no-synthetic             Skip synthetic pair generation");
  log("  --min-quality <0-1>        Drop visual units below this quality threshold");
  log("  --max-per-task <n>         Cap visual training units per task type");
  log("  --min-resolution <px>      Minimum image width/height in pixels (default: 32)");
  log("  --max-resolution <px>      Maximum image width/height in pixels (default: 4096)");
  log("  --split <name>             Restrict to a single split (e.g., train, val, test; holdouts forbidden)");
  log("  --exclude-splits <list>    Comma-separated split names to exclude");
  log("  --seed <n>                 PRNG seed for deterministic sampling (default: 42)");
}

function printHelp(): void {
  log(`${BOLD}repo-dataset${RESET} v${PKG.version}`);
  log("Convert any git repository into LLM training datasets");
  log("");
  log(`${CYAN}Commands:${RESET}`);
  log("  generate <path>          Generate training data from a code repository");
  log("  inspect <path>           Preview extraction without writing (dry run)");
  log("  visual generate <path>   Generate training data from a visual style repo");
  log("  visual inspect <path>    Preview visual extraction (dry run)");
  log("  visual validate <jsonl>  Quality report on a visual dataset");
  log("  validate <jsonl>         Quality report on a generated code dataset");
  log("  merge <f1> <f2> [...]    Deduplicate and merge multiple JSONL files");
  log("  info                     Show supported formats and extractors");
  log("");
  log(`${CYAN}Code Flags:${RESET}`);
  log("  --format <fmt>              Output: alpaca, sharegpt, openai, chatml, raw, completion, fim (default: alpaca)");
  log("  --output <dir>              Output directory, or '-' for stdout (default: ./dataset-output)");
  log("  --repo-name <name>          Override detected repository name");
  log("  --extractors <list>         Comma-separated extractors (default: code,commits,docs,tests; optional: config)");
  log("  --max-tokens <n>            Max tokens per example (default: 2048)");
  log("  --min-tokens <n>            Min tokens per example (default: 20)");
  log("  --commits <n>               Max commits to process (default: 100)");
  log("  --include <glob,...>        Include only matching files");
  log("  --exclude <glob,...>        Exclude matching files");
  log("  --balance <ratios>          Signal balance (e.g., code:3,docs:1,tests:2)");
  log("  --auto-balance              Apply sensible balance defaults");
  log("  --max-pairs <src:n,...>     Hard cap per source");
  log("  --global-max-pairs <n>      Memory cap on total pairs (default: 100000)");
  log("  --seed <n>                  PRNG seed for deterministic sampling (default: 42)");
  log("  --fim-rate <0-1>            FIM transform probability (default: 0.5)");
  log("  --fim-spm-rate <0-1>        FIM suffix-prefix-middle probability (default: 0.5)");
  log("  --include-metadata          Append metadata field to each JSONL line");
  log("  --pipe-to-backpropagate     Print backprop command after generation");
  log("  --validate                  Run validation on output after generation");
  log("  --stdout                    Write JSONL to stdout (progress goes to stderr)");
  log("");
  log(`${CYAN}Visual Flags:${RESET}`);
  log("  --format <fmt>              Visual format (default: visual_universal; run 'info' for all 10)");
  log("  --extractors <list>         Visual extractors (default: asset_record,comparison,constitution)");
  log("  --embed                     Base64-encode images into JSONL");
  log("  --allow-incomplete          Keep units with incomplete triangle");
  log("  --no-copy-images            Don't copy images to output folder");
  log("  --no-synthetic              Skip synthetic pair generation");
  log("  --min-quality <0-1>         Drop visual units below quality threshold");
  log("  --max-per-task <n>          Cap visual training units per task type");
  log("  --min-resolution <px>       Minimum image dimension in pixels (default: 32)");
  log("  --max-resolution <px>       Maximum image dimension in pixels (default: 4096)");
  log("  --split <name>              Target a single split (default excludes eval/holdout splits)");
  log("  --exclude-splits <list>     Comma-separated split names to exclude");
  log("");
  log(`${CYAN}General Flags:${RESET}`);
  log("  --json                      JSON output for automation");
  log("  --help, -h                  Show this help");
  log("  --version, -V               Show version");
}

// ── Config ──
async function buildConfig(repoPath: string, args: string[]): Promise<PipelineConfig> {
  const format = getFlagValue(args, "format") || "alpaca";
  if (!isValidFormat(format)) {
    fail(ErrorCodes.INVALID_FORMAT, `Invalid format: ${format}`, `Valid formats: ${getAllFormats().join(", ")}`);
  }

  const extractorStr = getFlagValue(args, "extractors") || "code,commits,docs,tests";
  const extractorNames = extractorStr.split(",").map((s) => s.trim());
  for (const name of extractorNames) {
    if (!isValidExtractor(name)) {
      fail(ErrorCodes.INVALID_EXTRACTOR, `Invalid extractor: ${name}`, `Valid: ${getAllExtractorNames().join(", ")}`);
    }
  }

  // Balance config
  let balance: BalanceConfig | null = null;
  if (hasFlag(args, "auto-balance")) {
    balance = getAutoBalanceConfig();
  }
  const balanceStr = getFlagValue(args, "balance");
  if (balanceStr) {
    balance = parseBalanceRatios(balanceStr);
  }
  const maxPairsStr = getFlagValue(args, "max-pairs");
  if (maxPairsStr && balance) {
    balance.maxPairs = parsePairCounts(maxPairsStr);
  } else if (maxPairsStr) {
    balance = { ratios: {}, maxPairs: parsePairCounts(maxPairsStr), minPairs: {} };
  }

  const repoName = getFlagValue(args, "repo-name") || await detectRepoName(repoPath);

  const includeStr = getFlagValue(args, "include");
  const excludeStr = getFlagValue(args, "exclude");
  const seedStr = getFlagValue(args, "seed");
  const seed = seedStr !== undefined ? parseSeedFlag(seedStr) : undefined;

  return {
    repoPath,
    repoName,
    outputDir: getFlagValue(args, "output") || "./dataset-output",
    format: format as OutputFormat,
    extractors: extractorNames as ExtractorName[],
    maxTokens: parseIntFlag(getFlagValue(args, "max-tokens") || "2048", "max-tokens"),
    minTokens: parseIntFlag(getFlagValue(args, "min-tokens") || "20", "min-tokens"),
    maxCommits: parseIntFlag(getFlagValue(args, "commits") || "100", "commits"),
    include: includeStr ? includeStr.split(",") : [],
    exclude: excludeStr ? excludeStr.split(",") : [],
    pipeToBackpropagate: hasFlag(args, "pipe-to-backpropagate"),
    json: hasFlag(args, "json"),
    balance,
    fimRate: parseFloatRate(getFlagValue(args, "fim-rate") || "0.5", "fim-rate"),
    fimSpmRate: parseFloatRate(getFlagValue(args, "fim-spm-rate") || "0.5", "fim-spm-rate"),
    includeMetadata: hasFlag(args, "include-metadata"),
    globalMaxPairs: parseIntFlag(getFlagValue(args, "global-max-pairs") || "100000", "global-max-pairs"),
    ...(seed !== undefined && { seed }),
  };
}

function parseIntFlag(raw: string, flag: string): number {
  const value = parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) {
    fail("INVALID_FLAG", `Invalid value for --${flag}: "${raw}"`, `--${flag} must be a positive integer`);
  }
  return value;
}

function parseSeedFlag(raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    fail("INVALID_FLAG", `Invalid value for --seed: "${raw}"`, "--seed must be a non-negative integer");
  }
  return value;
}

function parseFloatRate(raw: string, flag: string): number {
  const value = parseFloat(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    fail("INVALID_FLAG", `Invalid value for --${flag}: "${raw}"`, `--${flag} must be a number between 0 and 1`);
  }
  return value;
}

function parseBalanceRatios(str: string): BalanceConfig {
  const ratioEntries: Array<[string, number]> = [];
  for (const part of str.split(",")) {
    const raw = part.trim();
    const [name, val] = raw.split(":");
    if (name && val) {
      const trimmedName = name.trim();
      if (trimmedName === "__proto__" || trimmedName === "constructor" || trimmedName === "prototype") {
        fail("INVALID_FLAG", `Invalid extractor name in --balance: "${trimmedName}"`, `Use a valid extractor name`);
      }
      const value = parseInt(val, 10);
      if (!Number.isFinite(value) || value <= 0) {
        fail("INVALID_FLAG", `Invalid ratio value in --balance: expected positive integer, got "${raw}"`, `Each ratio must be extractor:N where N is a positive integer`);
      }
      ratioEntries.push([trimmedName, value]);
    }
  }
  const ratios = Object.fromEntries(ratioEntries) as Partial<Record<ExtractorName, number>>;
  return { ratios, maxPairs: {}, minPairs: {} };
}

function parsePairCounts(str: string): Partial<Record<ExtractorName, number>> {
  const countEntries: Array<[string, number]> = [];
  for (const part of str.split(",")) {
    const raw = part.trim();
    const [name, val] = raw.split(":");
    if (name && val) {
      const trimmedName = name.trim();
      if (trimmedName === "__proto__" || trimmedName === "constructor" || trimmedName === "prototype") {
        fail("INVALID_FLAG", `Invalid extractor name in --max-pairs: "${trimmedName}"`, `Use a valid extractor name`);
      }
      const value = parseInt(val, 10);
      if (!Number.isFinite(value) || value <= 0) {
        fail("INVALID_FLAG", `Invalid pair count in --max-pairs: expected positive integer, got "${raw}"`, `Each count must be extractor:N where N is a positive integer`);
      }
      countEntries.push([trimmedName, value]);
    }
  }
  return Object.fromEntries(countEntries) as Partial<Record<ExtractorName, number>>;
}

function formatRatios(ratios: Partial<Record<ExtractorName, number>>): string {
  return Object.entries(ratios).map(([k, v]) => `${k}:${v}`).join(", ");
}

// ── Main ──
const args = process.argv.slice(2);
const command = positionalArgs(args)[0] || "help";
const commandIndex = findPositionalIndex(args, 0);
const commandArgs = commandIndex !== -1
  ? [...args.slice(0, commandIndex), ...args.slice(commandIndex + 1)]
  : args;

if (hasFlag(args, "version") || args.includes("-V")) {
  log(`repo-dataset ${PKG.version}`);
  process.exit(0);
}

if (hasFlag(args, "help") || args.includes("-h") || command === "help") {
  printHelp();
  process.exit(0);
}

try {
  switch (command) {
    case "generate":
      await cmdGenerate(commandArgs);
      break;
    case "inspect":
      await cmdInspect(commandArgs);
      break;
    case "visual": {
      const subCommand = positionalArgs(commandArgs)[0];
      const subCommandIndex = findPositionalIndex(commandArgs, 0);
      const visualArgs = subCommandIndex !== -1
        ? [...commandArgs.slice(0, subCommandIndex), ...commandArgs.slice(subCommandIndex + 1)]
        : commandArgs;
      if (subCommand === "generate") {
        await cmdVisualGenerate(visualArgs);
      } else if (subCommand === "inspect") {
        await cmdVisualInspect(visualArgs);
      } else if (subCommand === "validate") {
        await cmdVisualValidate(visualArgs);
      } else {
        fail(ErrorCodes.UNKNOWN_COMMAND, `Unknown visual subcommand: ${subCommand}`, "Usage: repo-dataset visual generate|inspect|validate <path>");
      }
      break;
    }
    case "validate":
      await cmdValidate(commandArgs);
      break;
    case "merge":
      await cmdMerge(commandArgs);
      break;
    case "info":
      cmdInfo();
      break;
    default:
      fail(ErrorCodes.UNKNOWN_COMMAND, `Unknown command: ${command}`, "Run 'repo-dataset help' to see available commands");
  }
} catch (err) {
  if (err instanceof RepoDatasetError) {
    fail(err.code, err.message, err.hint);
  }
  const nodeErr = err as NodeJS.ErrnoException;
  if (nodeErr && nodeErr.code) {
    switch (nodeErr.code) {
      case "ENOSPC":
        fail(ErrorCodes.DISK_FULL, "Disk full: unable to write output", "Free disk space and try again");
        break;
      case "EACCES":
      case "EPERM":
        fail(ErrorCodes.PERMISSION_DENIED, nodeErr.message || "Permission denied", "Check write permissions on the output path");
        break;
      case "ENOENT":
        fail(ErrorCodes.FILE_NOT_FOUND, nodeErr.message || "File or directory not found", "Check that the path exists");
        break;
      default:
        fail(ErrorCodes.UNEXPECTED_ERROR, nodeErr.message || String(err), "An unexpected error occurred. If this persists, file an issue.");
    }
  }
  fail(ErrorCodes.UNEXPECTED_ERROR, err instanceof Error ? err.message : String(err), "An unexpected error occurred. If this persists, file an issue.");
}
