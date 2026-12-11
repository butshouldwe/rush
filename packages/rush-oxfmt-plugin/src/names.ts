/**
 * One set of command names the package offers. Each set is one entry in
 * `rush-plugin-manifest.json`, with its own `command-line.json` and entry
 * point: Rush takes command names from the package, never from the consumer,
 * so a repo picks a set by the `pluginName` it registers.
 */
export interface CommandNames {
  /** The manifest entry's `pluginName`. Rush reads its options from `common/config/rush-plugins/<pluginName>.json`. */
  readonly pluginName: string;
  /** The command that formats (mode `write`). */
  readonly format: string;
  /** The command that verifies and changes nothing (mode `check`). */
  readonly check: string;
}

/** `rush oxfmt` and `rush oxfmt-check`. */
export const DEFAULT_NAMES: CommandNames = {
  pluginName: 'rush-oxfmt-plugin',
  format: 'oxfmt',
  check: 'oxfmt-check',
};

/**
 * `rush oxfmt-plugin` and `rush oxfmt-plugin-check`, for a repo whose own
 * `command-line.json` already defines `oxfmt` or `oxfmt-check`. Rush refuses a
 * plugin command whose name is taken, and then fails every command.
 */
export const ALTERNATE_NAMES: CommandNames = {
  pluginName: 'rush-oxfmt-plugin-alternate-names',
  format: 'oxfmt-plugin',
  check: 'oxfmt-plugin-check',
};

/** Where Rush reads the options of the entry named `pluginName`, relative to the folder that holds `rush.json`. */
export function optionsFileFor(pluginName: string): string {
  return `common/config/rush-plugins/${pluginName}.json`;
}
