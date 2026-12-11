import { ALTERNATE_NAMES } from './names.js';
import { RushOxfmtPlugin } from './plugin.js';

/**
 * The manifest's second entry, `rush-oxfmt-plugin-alternate-names`: the same
 * plugin as `rush oxfmt-plugin` and `rush oxfmt-plugin-check`, for a repo whose
 * own `command-line.json` already defines `oxfmt` or `oxfmt-check`. Rush
 * constructs a plugin with its options only, so the names live in this class.
 */
export class RushOxfmtPluginAlternateNames extends RushOxfmtPlugin {
  constructor(options?: unknown) {
    super(options, ALTERNATE_NAMES);
  }
}

export default RushOxfmtPluginAlternateNames;
