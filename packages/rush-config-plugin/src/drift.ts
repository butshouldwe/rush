import { Predicate } from 'effect';
import { compareOrdinal } from './order.js';
import { sameObservation, type ObservedInput } from './read-context.js';
import type { EditPlan } from './edits.js';
import type { Diagnostic } from './types.js';

/** Key-order-independent serialization, so a plan round-tripped through a normalizer still matches. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    Predicate.isObject(item) && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .toSorted()
            .map((k) => [k, Reflect.get(item, k)]),
        )
      : item,
  );
}

const short = (hash: unknown): string => (typeof hash === 'string' ? hash.slice(0, 12) : 'none');
const stale = (message: string, file?: string): Diagnostic => ({
  code: 'STALE_PREVIEW',
  message: `${message}; create a fresh preview`,
  ...(file ? { file } : {}),
});

function describeChange(before: ObservedInput, after: ObservedInput): string {
  if (before.kind !== after.kind) {
    if (before.kind === 'missing') return `created (now a ${after.kind})`;
    if (after.kind === 'missing') return `removed (was a ${before.kind})`;
    return `type changed from ${before.kind} to ${after.kind}`;
  }
  if (before.canonicalPath !== after.canonicalPath)
    return `now resolves to ${after.canonicalPath} instead of ${before.canonicalPath}`;
  if (before.kind === 'file' && after.kind === 'file' && before.sha256 !== after.sha256)
    return `content changed, sha256 ${short(before.sha256)} -> ${short(after.sha256)}`;
  if (before.kind === 'symlink' && after.kind === 'symlink' && before.link !== after.link)
    return `link target changed from ${before.link} to ${after.link}`;
  if (
    before.kind === 'directory' &&
    after.kind === 'directory' &&
    before.entriesSha256 !== after.entriesSha256
  )
    return 'directory entries changed';
  return 'replaced (device, inode or mode changed)';
}

/** Inputs whose previewed observation differs from the fresh preview's, in path order. */
function inputDrift(
  previewed: unknown,
  current: readonly ObservedInput[],
): { file: string; change: string }[] {
  if (!Array.isArray(previewed)) return [];
  const before = new Map<string, ObservedInput>();
  for (const item of previewed)
    if (Predicate.isObject(item) && typeof item.path === 'string')
      before.set(item.path, item as unknown as ObservedInput);
  const after = new Map(current.map((input) => [input.path, input]));
  const drift: { file: string; change: string }[] = [];
  for (const file of [...new Set([...before.keys(), ...after.keys()])].toSorted(compareOrdinal)) {
    const was = before.get(file),
      now = after.get(file);
    if (!was) drift.push({ file, change: 'newly read by the request' });
    else if (!now) drift.push({ file, change: 'no longer read by the request' });
    else if (!sameObservation(was, now)) drift.push({ file, change: describeChange(was, now) });
  }
  return drift;
}

/**
 * Why a submitted plan no longer matches a fresh preview of its own request, naming the first
 * thing that drifted, or `undefined` when it still matches. The final comparison is the full
 * plan, so a plan is never accepted because the specific checks above it missed a difference.
 */
export function planDrift(
  saved: { root: string; planId: string },
  submitted: EditPlan,
  fresh: EditPlan,
): Diagnostic | undefined {
  if (fresh.root !== saved.root)
    return stale(`The repository now resolves to ${fresh.root}, not the previewed ${saved.root}`);
  const inputs = inputDrift(submitted.inputs, fresh.inputs);
  if (inputs.length) {
    const first = inputs[0]!;
    const others =
      inputs.length > 1
        ? `; ${inputs.length - 1} other input${inputs.length > 2 ? 's' : ''} also changed`
        : '';
    return stale(`Input changed since preview: ${first.change}${others}`, first.file);
  }
  const targets: readonly unknown[] = Array.isArray(submitted.targets) ? submitted.targets : [];
  for (let i = 0; i < Math.max(targets.length, fresh.targets.length); i++) {
    const was = targets[i],
      now = fresh.targets[i];
    if (canonical(was) === canonical(now)) continue;
    const file =
      now?.file ?? (Predicate.isObject(was) && typeof was.file === 'string' ? was.file : undefined);
    return stale('Planned change does not match a fresh preview of the same request', file);
  }
  if (fresh.sourceScopeFingerprint !== submitted.sourceScopeFingerprint)
    return stale('Shared-source relationships changed since preview');
  if (canonical(fresh.scope) !== canonical(submitted.scope))
    return stale('Affected consumer scope changed since preview');
  if (canonical(fresh.effective) !== canonical(submitted.effective))
    return stale('Effective configuration changed since preview');
  if (
    fresh.planId !== saved.planId ||
    canonical({ ...fresh, unrelated: undefined }) !==
      canonical({ ...submitted, unrelated: undefined })
  )
    return stale('Preview no longer matches its inputs or request');
  return undefined;
}
