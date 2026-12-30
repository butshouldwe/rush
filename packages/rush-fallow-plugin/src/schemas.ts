import { z } from 'zod';

/** Zod schema for fallow's `--format json` error envelope (`error: true`, exit 2 on invalid config/input). */
export const fallowErrorOutputSchema = z.looseObject({
  error: z.literal(true),
  message: z.string(),
  exit_code: z.number().int().optional(),
  code: z.string().nullish(),
  help: z.string().nullish(),
});

export const fallowWorkspaceDiagnosticSchema = z.looseObject({
  path: z.string(),
  kind: z.string(),
  message: z.string(),
  degrades_analysis: z.boolean().optional(),
});

export const fallowRequestOutcomeSchema = z.looseObject({
  status: z.string(),
  affects: z.string().optional(),
  requested: z.unknown().optional(),
  reason: z.string().nullish(),
  message: z.string().nullish(),
});

export const fallowSkippedAnalysisSchema = z.looseObject({
  analysis: z.enum(['dead-code', 'architecture', 'duplication', 'health']),
  reason: z.enum(['not-requested', 'off-by-config']),
  config_key: z.string().nullish(),
});

export const fallowRuleSummarySchema = z.looseObject({
  total_findings: z.number().int().nonnegative().optional(),
  by_rule: z.record(z.string(), z.number().int().nonnegative()).optional(),
});

export const fallowFindingLocationSchema = z.looseObject({
  path: z.string(),
  line: z.number().int().nonnegative().optional(),
  col: z.number().int().nonnegative().optional(),
});

export const fallowCheckFindingSchema = z.looseObject({
  rule: z.string(),
  finding_id: z.string().optional(),
  severity: z.enum(['error', 'warn']).optional(),
  location: fallowFindingLocationSchema.optional(),
  details: z.record(z.string(), z.unknown()),
});

/** Zod schema for fallow v4 `dead_code` and `architecture` sections (`schema_version: 1`). */
export const fallowCheckSectionSchema = z.looseObject({
  schema_version: z.number().int().optional(),
  total_findings: z.number().int().nonnegative(),
  summary: fallowRuleSummarySchema.optional(),
  findings: z.array(fallowCheckFindingSchema),
  workspace_diagnostics: z.array(fallowWorkspaceDiagnosticSchema).optional(),
});

export const fallowDuplicationSectionSchema = z.looseObject({
  schema_version: z.number().int().optional(),
  stats: z.record(z.string(), z.unknown()).optional(),
  summary: fallowRuleSummarySchema.optional(),
  findings: z.array(z.unknown()).optional(),
});

export const fallowHealthSectionSchema = z.looseObject({
  schema_version: z.number().int().optional(),
  summary: z.record(z.string(), z.unknown()).optional(),
  findings: z.array(z.unknown()).optional(),
});

const envelopeFields = {
  protocol_version: z.number().int().optional(),
  schema_version: z.number().int().optional(),
  version: z.string().optional(),
  request_outcomes: z.record(z.string(), fallowRequestOutcomeSchema).nullish(),
  workspace_diagnostics: z.array(fallowWorkspaceDiagnosticSchema).optional(),
  skipped: z.array(fallowSkippedAnalysisSchema).optional(),
};

/** Zod schema for `fallow --report-only --format json` (`kind: "combined"`). */
export const fallowCombinedOutputSchema = z.looseObject({
  kind: z.literal('combined'),
  ...envelopeFields,
  summary: fallowRuleSummarySchema.optional(),
  dead_code: fallowCheckSectionSchema.nullish(),
  architecture: fallowCheckSectionSchema.nullish(),
  duplication: fallowDuplicationSectionSchema.nullish(),
  health: fallowHealthSectionSchema.nullish(),
});

/** Zod schema for `fallow dead-code --report-only --format json` (`kind: "dead-code"`). */
export const fallowDeadCodeOutputSchema = z.looseObject({
  kind: z.literal('dead-code'),
  ...envelopeFields,
  total_findings: z.number().int().nonnegative(),
  summary: fallowRuleSummarySchema.optional(),
  findings: z.array(fallowCheckFindingSchema),
});

/** Zod schema for `fallow audit --report-only --format json` (`kind: "audit"`). */
export const fallowAuditOutputSchema = z.looseObject({
  kind: z.literal('audit'),
  ...envelopeFields,
  changed_files_count: z.number().int().nonnegative(),
  base_ref: z.string(),
  base_snapshot_skipped: z.boolean().nullish(),
  summary: z.looseObject({
    dead_code_findings: z.number().int().nonnegative(),
    dead_code_skipped: z.boolean().optional(),
    total_findings: z.number().int().nonnegative().optional(),
    by_rule: z.record(z.string(), z.number().int().nonnegative()).optional(),
  }),
  attribution: z.looseObject({
    gate: z.string(),
    dead_code_introduced: z.number().int().nonnegative(),
    dead_code_inherited: z.number().int().nonnegative(),
  }),
  dead_code: fallowCheckSectionSchema.nullish(),
  architecture: fallowCheckSectionSchema.nullish(),
});

/** Zod schema for `fallow project info --files --format json` (`kind: "project-info"`). */
export const fallowProjectInfoFilesSchema = z.looseObject({
  kind: z.string().optional(),
  files: z.array(z.string()),
});
