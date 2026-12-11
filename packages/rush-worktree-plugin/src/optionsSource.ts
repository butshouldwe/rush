import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_OPTIONS_FILE } from './pluginOptions.js';

/** Which options file a create or remove read, and whether the checkout it
 * ran from holds a different one. */
export interface OptionsSource {
  /** The main checkout's options file: the one create and remove read, from
   * any worktree of the repository. */
  file: string;
  /** False when that file does not exist, so the defaults applied. */
  exists: boolean;
  /** Set when the command ran from a linked worktree whose own options file
   * the main checkout's does not match, or the main checkout lacks. */
  warning?: string;
}

/** Describe the options source for a command whose checkout is `running`
 * and whose main checkout is `main` (the same path outside a linked
 * worktree). Reads the files only; parsing stays with loadPluginOptions. */
export function describeOptionsSource(running: string, main: string): OptionsSource {
  const file = path.join(main, PLUGIN_OPTIONS_FILE);
  const mainText = readIfPresent(file);
  const source: OptionsSource = { file, exists: mainText.content !== undefined };
  if (running === main) return source;
  const own = path.join(running, PLUGIN_OPTIONS_FILE);
  const ownText = readIfPresent(own);
  const remedy =
    'for this run, pass the setting as a flag (such as --layout); to change it for every worktree, update the main checkout';
  if (ownText.error !== undefined) {
    source.warning = `${own} cannot be read (${ownText.error}); options are read from the main checkout, ${file}, not from this worktree`;
  } else if (ownText.content !== undefined) {
    // A worktree with no file of its own takes the main checkout's, as designed.
    if (mainText.content === undefined) {
      source.warning = `${own} is not applied: options are read from the main checkout, which has no ${file}, so the defaults apply; ${remedy}`;
    } else if (!ownText.content.equals(mainText.content)) {
      source.warning = `${own} is not applied: options are read from the main checkout, and ${file} differs from it; ${remedy}`;
    }
  }
  return source;
}

/** The report lines for an options source, without indentation. */
export function optionsSourceLines(source: OptionsSource): string[] {
  const lines = [
    source.exists ? `options: ${source.file}` : `options: defaults (no ${source.file})`,
  ];
  if (source.warning !== undefined) lines.push(`warning: ${source.warning}`);
  return lines;
}

function readIfPresent(file: string): { content?: Buffer; error?: string } {
  try {
    return { content: fs.readFileSync(file) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return {};
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
