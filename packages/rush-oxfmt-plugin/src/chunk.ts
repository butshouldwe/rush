/**
 * Command-line budget per child process, in UTF-16 code units of argument
 * text. Windows caps a whole command line at 32,767 characters; POSIX
 * `ARG_MAX` is far larger but shared with the environment. Both budgets leave
 * room for the fixed arguments and the environment.
 */
export function argBudget(platform: NodeJS.Platform = process.platform): number {
  return platform === 'win32' ? 24_000 : 128_000;
}

/** Split `args` into batches whose joined length stays within `budget`. */
export function chunkArgs(args: readonly string[], budget: number = argBudget()): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let size = 0;
  for (const arg of args) {
    const cost = arg.length + 3; // separator plus worst-case quoting
    if (current.length > 0 && size + cost > budget) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(arg);
    size += cost;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}
