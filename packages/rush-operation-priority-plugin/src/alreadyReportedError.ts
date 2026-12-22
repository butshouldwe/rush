// This file is identical in every plugin of the family that contributes commands.
// docs/family-conventions.md registers it.

/**
 * The type UUID that `@rushstack/node-core-library` registers for its
 * `AlreadyReportedError`.
 */
export const ALREADY_REPORTED_ERROR_UUID = 'f26b0640-a49b-49d1-9ead-1a516d5920c7';

/**
 * Thrown after a command has reported its own failure and set `process.exitCode`.
 *
 * Rush resets the exit code to 0 when a command hook returns. On an error that
 * passes `instanceof AlreadyReportedError` it prints nothing further and exits
 * with `process.exitCode`. That check is node-core-library's `TypeUuid`: it looks
 * for this UUID on the error's prototype chain, never at class identity, so this
 * class is recognised exactly as an imported one would be, without a runtime
 * dependency. The plugin tests check it against the real class.
 */
export class AlreadyReportedError extends Error {
  constructor() {
    super('An error occurred.');
    this.name = 'AlreadyReportedError';
  }
}

Object.defineProperty(AlreadyReportedError.prototype, Symbol.for('TypeUuid.classPrototypeUuid'), {
  value: ALREADY_REPORTED_ERROR_UUID,
});
