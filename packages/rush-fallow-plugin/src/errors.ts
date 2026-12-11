export type FallowRushErrorCode =
  /** fallow failed, printed something other than a result, or reported a
   * result of the wrong kind. */
  | 'FALLOW_RUSH_ENGINE_ERROR'
  /** fallow could not apply `--changed-since` (unknown ref, shallow clone),
   * `--base` has no merge base with HEAD, or an audit skipped its base
   * snapshot. */
  | 'FALLOW_RUSH_REF_NOT_APPLIED'
  /** fallow's total for a pass does not match the findings the plugin can
   * account for, so the report would be incomplete. */
  | 'FALLOW_RUSH_ACCOUNTING_MISMATCH'
  /** A fallow pass ran past `--pass-timeout` and was killed. */
  | 'FALLOW_RUSH_TIMEOUT';

/**
 * A scan failure with a stable, machine-readable code. The CLI prints the
 * code with the message and exits with `exitCode`: 2 when a request could not
 * be honoured (the caller has to change something), 1 otherwise.
 */
export class FallowRushError extends Error {
  readonly code: FallowRushErrorCode;
  readonly exitCode: 1 | 2;

  constructor(code: FallowRushErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'FallowRushError';
    this.code = code;
    this.exitCode = code === 'FALLOW_RUSH_REF_NOT_APPLIED' ? 2 : 1;
  }
}
