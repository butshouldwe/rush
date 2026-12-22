/**
 * Ordinal string order: UTF-16 code units, the order `Array.prototype.sort` uses by default.
 *
 * `localeCompare` consults the process locale (Czech collates "ch" after "h"), so anything
 * sorted with it can come out in a different order on a differently configured machine. Every
 * ordering that reaches output, a plan or a hash uses this comparator instead.
 *
 * Each plugin keeps its own copy of this file, byte for byte, so its tarball stays
 * self-contained. `scripts/family-conventions.test.mjs` fails when a copy drifts.
 */
export const compareOrdinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
