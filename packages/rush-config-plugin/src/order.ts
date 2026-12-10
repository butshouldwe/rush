/**
 * Ordinal string order: UTF-16 code units, the order `Array.prototype.sort` uses by default.
 *
 * Plan identity hashes sorted inputs, so every ordering that reaches a plan must be the same on
 * every machine. `localeCompare` consults the process locale (Czech collates "ch" after "h"),
 * which made a plan previewed under one locale stale under another.
 */
export const compareOrdinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
