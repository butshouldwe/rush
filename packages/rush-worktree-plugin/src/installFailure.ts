/**
 * Why a `rush install` failed, and what to do about it.
 *
 * Rush ends a failed install with `ERROR: Process exited with code 1`, and
 * pnpm's own error is a dozen lines above it, under a list of the auth
 * settings it found and the command line Rush ran. Whoever reads only the
 * last lines learns nothing. Most failures in a new worktree fall into a few
 * classes, each with one known response, and each class has a signature that
 * Rush or pnpm prints verbatim. This module finds that signature in the full
 * output and names the class, the line that proved it, and the remedy.
 *
 * Every pattern below is matched on text with its colour codes removed, and
 * each comes from the message as the tool prints it:
 *  - Rush: `Current PNPM store path does not match the last one used`, with
 *    `Old Path:` / `New Path:` lines (rush-lib's install-state check, 5.172 to
 *    5.182), and `… is out of date. You need to run "rush update".`.
 *  - pnpm: error codes are `ERR_PNPM_<CODE>`, printed as `[ERR_PNPM_<CODE>]`
 *    by pnpm 11 and as ` ERR_PNPM_<CODE> ` by pnpm 10, so codes are matched
 *    as words. A registry answer of 401 or 403 is `FETCH_401` / `FETCH_403`;
 *    a registry that cannot be reached, after pnpm's retries, is
 *    `META_FETCH_FAIL` or `FETCH_TIMEOUT`; a version the minimumReleaseAge
 *    policy rejects is `MINIMUM_RELEASE_AGE_VIOLATION` (lockfile
 *    verification) or `NO_MATURE_MATCHING_VERSION` (resolution).
 *  - pnpm, a fault while linking packages out of its store: pnpm's worker
 *    client (`@pnpm/worker`, `lib/index.js`) rethrows a failed store
 *    operation as `PnpmError(error.code ?? 'LINKING_FAILED', …)` from
 *    `importPackage`, and as the same with other fallbacks from its siblings,
 *    and `@pnpm/error` prefixes the code with `ERR_PNPM_` (pnpm 10.30.3
 *    `dist/pnpm.cjs`, pnpm 11.29.0 `dist/pnpm.mjs`, where the message also
 *    starts `[importPackage <dir>]`). So a link step that failed without an
 *    error code is `LINKING_FAILED`, and a rename into a directory that was
 *    not empty is `ENOTEMPTY`: `renameOverwriteSync` (rename-overwrite 7.0.1,
 *    in pnpm 11.29.0's `dist/worker.js`) clears the target and renames
 *    again, so the error gets out only when the target was filled again in
 *    between, by another writer linking the same package.
 *  - pnpm's trust policy: `@pnpm/npm-resolver`'s `lib/trustChecks.js`
 *    throws `TRUST_DOWNGRADE` with `High-risk trust downgrade for
 *    "<name>@<version>"` (pnpm 10.30.3 and 11.29.0). pnpm 11's lockfile
 *    verification (`verifyLockfileResolutions.js`) reports that code when
 *    every refused entry has it; when entries were refused for different
 *    reasons it reports `LOCKFILE_RESOLUTION_VERIFICATION` and tags each
 *    entry `[TRUST_DOWNGRADE]` with the same sentence, so the sentence is
 *    matched too. pnpm 12.6.0's binary carries the same code and sentence;
 *    its store faults carry other codes, which `store` does not match.
 *  - npm (which bootstraps Rush through install-run-rush.js): `npm error code
 *    E403` (npm 10 and 11). The patterns also accept the older `npm ERR!`
 *    prefix.
 */

/** The failure classes, in the order they are tested. A log can carry more
 * than one signature: an install Rush refused to start never reached the
 * registry, so its refusal wins over anything pnpm printed on the way. Then:
 *  - `registry-auth` before pnpm's policy refusals, which read the same
 *    registry: until it accepts the credentials, no verdict is complete.
 *  - `trust` before `release-age`: one lockfile report can carry both, and
 *    only the release-age entries clear with time.
 *  - `store` after the registry and policy classes: when one log carries
 *    both, no second run passes until those are fixed, so the retry would
 *    only cost time. And before `network`, whose bare error names pnpm also
 *    prints in its retry warnings (`GET <url> error (ETIMEDOUT). Will retry
 *    in …`, pnpm 11.29.0's default reporter) during installs that then fail
 *    for another reason. `store` and `store-path` never meet in one install:
 *    Rush refuses to start before pnpm links anything. */
export const INSTALL_FAILURE_CLASSES = [
  'timeout',
  'store-path',
  'lockfile',
  'registry-auth',
  'trust',
  'release-age',
  'store',
  'network',
  'unknown',
] as const;
export type InstallFailureClass = (typeof INSTALL_FAILURE_CLASSES)[number];

export interface InstallFailure {
  class: InstallFailureClass;
  /** What identified the class, colour codes removed, at most
   * {@link EVIDENCE_MAX} characters: the line pnpm or npm printed, or, for
   * Rush's own messages, which Rush wraps at the console width, the whole
   * paragraph. For `unknown`, the last lines that look like an error. Never a
   * line after a pnpm or npm error: pnpm prints the auth settings it found
   * right under a 401/403. */
  evidence: string;
  /** What to do, in one or two sentences, with the repository's hint for this
   * class (`install.hints` in the options file) appended. */
  remedy: string;
}

/** Repository-specific text appended to the remedy of a class: where to renew
 * a registry token, which VPN to connect, whom to ask. */
export type InstallHints = Partial<Record<InstallFailureClass, string>>;

export interface ClassifyContext {
  /** The install was stopped at its deadline. */
  timedOut?: boolean;
  /** The deadline, for the timeout remedy. */
  timeoutSeconds?: number;
  hints?: InstallHints;
}

/** Longest evidence kept, in characters. */
export const EVIDENCE_MAX = 300;

// oxlint-disable-next-line no-control-regex -- colour codes are what this removes.
const ANSI = /\u001B\[[0-9;?]*[A-Za-z]/g;

export function stripAnsi(text: string): string {
  return text.replaceAll(ANSI, '');
}

/** Drop `user:password@` from any URL in a line, in case a tool printed one. */
function withoutUserInfo(line: string): string {
  return line.replaceAll(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1');
}

function evidenceOf(line: string): string {
  const clean = withoutUserInfo(line.trim());
  return clean.length > EVIDENCE_MAX ? `${clean.slice(0, EVIDENCE_MAX - 1)}…` : clean;
}

interface Signature {
  class: Exclude<InstallFailureClass, 'timeout' | 'unknown'>;
  pattern: RegExp;
  /** Matched against paragraphs (consecutive non-blank lines, joined by one
   * space) instead of single lines. Only for Rush's own messages: Rush wraps
   * an error it throws at the console width, 80 columns when the output is
   * not a terminal, so its sentences and the paths under `Old Path:` break
   * across lines. */
  paragraph?: true;
}

const SIGNATURES: readonly Signature[] = [
  {
    class: 'store-path',
    pattern: /Current PNPM store path does not match the last one used/,
    paragraph: true,
  },
  {
    class: 'lockfile',
    pattern: /is out of date\. You need to run "rush update"/,
    paragraph: true,
  },
  { class: 'lockfile', pattern: /\bERR_PNPM_OUTDATED_LOCKFILE\b/ },
  { class: 'registry-auth', pattern: /\bERR_PNPM_FETCH_40[13]\b/ },
  { class: 'registry-auth', pattern: /^npm (?:error|ERR!) code E40[13]\b/ },
  { class: 'trust', pattern: /\bERR_PNPM_TRUST_DOWNGRADE\b/ },
  { class: 'trust', pattern: /High-risk trust downgrade for "/ },
  {
    class: 'release-age',
    pattern: /\bERR_PNPM_(?:MINIMUM_RELEASE_AGE_VIOLATION|NO_MATURE_MATCHING_VERSION)\b/,
  },
  { class: 'store', pattern: /\bERR_PNPM_(?:ENOTEMPTY|LINKING_FAILED)\b/ },
  { class: 'network', pattern: /\bERR_PNPM_(?:META_FETCH_FAIL|FETCH_TIMEOUT)\b/ },
  { class: 'network', pattern: /\bUND_ERR_(?:HEADERS|BODY|CONNECT)_TIMEOUT\b/ },
  {
    class: 'network',
    pattern:
      /\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH)\b/,
  },
  { class: 'network', pattern: /^npm (?:error|ERR!) code (?:ECONNREFUSED|ENOTFOUND|ETIMEDOUT)\b/ },
];

/** The signatures in test order: by class, then as listed. */
const ORDERED_SIGNATURES = SIGNATURES.toSorted(
  (a, b) => INSTALL_FAILURE_CLASSES.indexOf(a.class) - INSTALL_FAILURE_CLASSES.indexOf(b.class),
);

/** Consecutive non-blank lines, trimmed and joined by one space. Where Rush
 * wrapped a line at a space, this restores it. */
function paragraphsOf(lines: readonly string[]): string[] {
  const paragraphs: string[] = [];
  let current: string[] = [];
  for (const line of [...lines, '']) {
    const text = line.trim();
    if (text !== '') {
      current.push(text);
    } else if (current.length > 0) {
      paragraphs.push(current.join(' '));
      current = [];
    }
  }
  return paragraphs;
}

/** The first signature found, in test order, and the line or paragraph it
 * matched. */
function findSignature(
  lines: readonly string[],
  paragraphs: readonly string[],
): { class: Signature['class']; line: string } | undefined {
  for (const signature of ORDERED_SIGNATURES) {
    const line = (signature.paragraph ? paragraphs : lines).find((candidate) =>
      signature.pattern.test(candidate),
    );
    if (line !== undefined) return { class: signature.class, line };
  }
  return undefined;
}

/** Rush's closing lines, which say only that something failed. */
const NOISE = [
  /^ERROR: (?:Error: )?Process exited with code \d+$/,
  /^Giving up after \d+ attempts?$/,
  /^The command failed:$/,
];

/** The last lines that could be the error itself, for `unknown`: everything
 * after Rush's "The command failed:" is the command line it ran and its exit
 * code, so the search ends there when Rush printed one. */
function lastErrorLines(lines: readonly string[]): string {
  let end = lines.length;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i]!.trim() === 'The command failed:') {
      end = i;
      break;
    }
  }
  const picked: string[] = [];
  for (let i = end - 1; i >= 0 && picked.length < 3; i -= 1) {
    const line = lines[i]!.trim();
    if (line === '' || NOISE.some((noise) => noise.test(line))) continue;
    picked.unshift(line);
  }
  if (picked.length === 0) return 'the install printed nothing that names the failure';
  return evidenceOf(picked.join(' | '));
}

/** `Old Path:` and `New Path:` from Rush's store-path refusal. Rush prints
 * both in one paragraph, each path on its label's line when it fits and on
 * the next line when it does not. */
function storePaths(paragraphs: readonly string[]): { old?: string; now?: string } {
  for (const paragraph of paragraphs) {
    const old = /\bOld Path:\s*(.+?)\s*(?:\bNew Path:|$)/.exec(paragraph)?.[1];
    const now = /\bNew Path:\s*(.+?)\s*$/.exec(paragraph)?.[1];
    if (old === undefined && now === undefined) continue;
    return { ...(old === undefined ? {} : { old }), ...(now === undefined ? {} : { now }) };
  }
  return {};
}

/** `name@version was published at <time>` from pnpm's release-age report. */
function tooRecent(lines: readonly string[]): string | undefined {
  for (const line of lines) {
    const match = /^\s+(\S+@\S+) was published at (\S+?),/.exec(line);
    if (match) return `${match[1]} (published ${match[2]})`;
  }
  return undefined;
}

/** The `name@version` entries pnpm's trust policy refused, from its
 * `High-risk trust downgrade for "<name>@<version>"` sentences. */
function trustRefused(lines: readonly string[]): string | undefined {
  const refused = new Set<string>();
  for (const line of lines) {
    const match = /High-risk trust downgrade for "([^"]+)"/.exec(line);
    if (match) refused.add(match[1]!);
  }
  const [first, ...rest] = [...refused];
  if (first === undefined) return undefined;
  return rest.length === 0 ? first : `${first} and ${rest.length} more`;
}

function remedyFor(
  kind: InstallFailureClass,
  lines: readonly string[],
  paragraphs: readonly string[],
  context: ClassifyContext,
): string {
  switch (kind) {
    case 'timeout':
      return `the install was still running after install.timeoutSeconds (${context.timeoutSeconds ?? '?'} s) and was stopped, together with every process it started; the log ends where it stalled. A first install that is only slow needs a larger install.timeoutSeconds in the options file.`;
    case 'store-path': {
      const { old, now } = storePaths(paragraphs);
      if (old !== undefined && old.startsWith('<')) {
        return `the last install used pnpm's global store and this one resolves ${now ?? 'another path'}: run the create again without RUSH_PNPM_STORE_PATH. To move to the new store instead, run \`rush install --purge\` in the worktree, as Rush suggests: it deletes the worktree's install state and installs again from nothing.`;
      }
      return `Rush will not install into a store other than the one the last install recorded (${old ?? 'see the log'}, now ${now ?? 'another path'}): run the create again with RUSH_PNPM_STORE_PATH=${old ?? '<the old path>'}. To move to the new store instead, run \`rush install --purge\` in the worktree, as Rush suggests: it deletes the worktree's install state and installs again from nothing.`;
    }
    case 'lockfile':
      return 'the lockfile at this commit does not satisfy its package.json files: run `rush update` and commit the lockfile, or base the worktree on a commit whose lockfile is current.';
    case 'registry-auth':
      return 'the registry refused the credentials pnpm sent (HTTP 401 or 403), so they are missing, expired or not allowed for this package: renew the token for that registry, then run the create again, which converges. Running it again without new credentials fails the same way.';
    case 'trust': {
      const which = trustRefused(lines);
      return `pnpm's trust policy refused ${which ?? 'a lockfile entry'}: it compared the trust evidence of that version with the versions published before it, and an earlier one had stronger evidence. Inspect the package and the lockfile change that brought this version in; running the create again fails the same way.`;
    }
    case 'store':
      return "pnpm failed while linking packages out of its store: a directory it moved a package into was not empty (ENOTEMPTY), or a link step failed (LINKING_FAILED). Such an install is run once more when at least a quarter of install.timeoutSeconds is left; the detail says whether it was. When that run fails the same way, or was not run, run `rush install` in the worktree; a repository that turns on pnpm's global virtual store can try that install with it off (pnpm 11: pnpm_config_virtual_store_type=project; pnpm 10: npm_config_enable_global_virtual_store=false).";
    case 'release-age': {
      const which = tooRecent(lines);
      return `pnpm's minimumReleaseAge policy rejected ${which ?? 'a version published too recently'}. It installs once the version is older than the policy's cutoff; exempting a package (minimumReleaseAgeExclude) is a decision for the repository, not for one worktree.`;
    }
    case 'network':
      return 'the registry could not be reached, after pnpm had retried: check the network, VPN or proxy, then run the create again, which converges.';
    case 'unknown':
      return 'no known failure signature: the log holds the complete output.';
  }
}

/** Name the failure in a failed install's output. */
export function classifyInstallFailure(
  output: string,
  context: ClassifyContext = {},
): InstallFailure {
  const lines = stripAnsi(output).split(/\r?\n/);
  const paragraphs = paragraphsOf(lines);
  let kind: InstallFailureClass = 'unknown';
  let evidence: string | undefined;
  if (context.timedOut) {
    kind = 'timeout';
    evidence = `stopped after ${context.timeoutSeconds ?? '?'} s`;
  } else {
    const found = findSignature(lines, paragraphs);
    if (found !== undefined) {
      kind = found.class;
      evidence = evidenceOf(found.line);
    }
  }
  const hint = context.hints?.[kind]?.trim();
  const remedy = remedyFor(kind, lines, paragraphs, context);
  return {
    class: kind,
    evidence: evidence ?? lastErrorLines(lines),
    remedy: hint ? `${remedy} ${hint}` : remedy,
  };
}

/** One line for a stage detail: class, evidence, remedy. */
export function formatInstallFailure(failure: InstallFailure): string {
  return `${failure.class}: ${failure.evidence} · ${failure.remedy}`;
}
