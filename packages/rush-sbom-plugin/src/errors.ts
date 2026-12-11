/**
 * Thrown for argv/config-shaped problems the CLI maps to exit 2 (usage), as
 * opposed to runtime/generation failures which map to exit 1. Lives in its
 * own module so both run.ts and scenarios.ts can throw it without an import
 * cycle. Mirrors fallow-rush's ScopeConflictError split.
 */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

/**
 * Thrown when a deployment has no `rush deploy` output in this checkout: the
 * scenario was not deployed here. Still a failure (exit 1), so a missing
 * deployment never passes silently; the type lets the CLI tell "not deployed
 * in this job" apart from a deployment that could not be described.
 */
export class DeployOutputMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeployOutputMissingError';
  }
}
