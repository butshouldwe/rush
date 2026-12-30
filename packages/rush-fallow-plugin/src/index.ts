export { run, type RunContext, type ResultEnvelope } from './cliMain.js';
export {
  scan,
  scanPooled,
  DEFAULT_PASS_TIMEOUT_MS,
  SCHEMA_VERSIONS,
  type ScanOptions,
  type PoolOptions,
  type ProcessRunner,
  type AsyncProcessRunner,
  type ProcessResult,
} from './scan.js';
export { resolveNativeEngine, type NativeEngine, type PassedOver } from './engine.js';
export {
  aggregateFindings,
  buildRollup,
  findingsFromCheck,
  attributePath,
  projectPassNeedsRootFiles,
  RUSH_PLUMBING,
  UNATTRIBUTED,
  type BuildRollupInput,
} from './rollup.js';
export {
  writeReports,
  monorepoMarkdown,
  projectMarkdown,
  projectFileBase,
  ScopeConflictError,
  type WriteReportsOptions,
} from './report.js';
export {
  fallowAuditOutputSchema,
  fallowCheckFindingSchema,
  fallowCheckSectionSchema,
  fallowCombinedOutputSchema,
  fallowDeadCodeOutputSchema,
  fallowDuplicationSectionSchema,
  fallowErrorOutputSchema,
  fallowHealthSectionSchema,
  fallowProjectInfoFilesSchema,
  fallowRuleSummarySchema,
  fallowSkippedAnalysisSchema,
  fallowWorkspaceDiagnosticSchema,
} from './schemas.js';
export { findRushRepo, parseJsonc } from './rushRepo.js';
export { fallowBin, fallowMcpBin, fallowVersion, fallowPackageDir } from './fallowBin.js';
export { FallowRushError, type FallowRushErrorCode } from './errors.js';
// changeDetection.ts (the Rush-native change-detection seam) is deliberately
// NOT re-exported: its v2 signature isn't settled, so publishing the stub
// would turn an internal seam into breaking-change surface.
export type * from './types.js';
