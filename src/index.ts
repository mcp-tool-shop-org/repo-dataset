/** @mcptoolshop/repo-dataset — library exports */

export type {
  RepoInfo,
  LanguageStats,
  FileEntry,
  CommitInfo,
  ExtractedPair,
  PairMetadata,
  PipelineConfig,
  PipelineResult,
  ExtractionContext,
  Extractor,
  Formatter,
  OutputFormat,
  ExtractorName,
  SignalType,
  ExtractorSubType,
  BalanceConfig,
  SourceStats,
  DatasetManifest,
} from "./types.js";

export { runPipeline, inspectPipeline } from "./pipeline/runner.js";
export { scanRepo } from "./discovery/scanner.js";
export { getExtractors, getAllExtractorNames } from "./extractors/registry.js";
export { getFormatter, getAllFormats } from "./formatters/registry.js";
export { applyBalance, getAutoBalanceConfig } from "./pipeline/balance.js";
export { estimateTokens } from "./pipeline/tokens.js";
export { RepoDatasetError, ErrorCodes } from "./errors.js";
export { runValidation } from "./validate/report.js";

// Visual pipeline
export type {
  AssetRecord,
  ComparisonRecord,
  VisualRepoInfo,
  ExtractionYield,
  VisualPipelineConfig,
  VisualPipelineResult,
  VisualOutputFormat,
  VisualExtractorName,
  SplitIsolationSummary,
} from "./types.js";
export { scanVisualRepo } from "./visual/scanner.js";
export { runVisualPipeline, inspectVisualPipeline } from "./visual/runner.js";
export { getVisualFormatter, getAllVisualFormats } from "./visual/formatters.js";
