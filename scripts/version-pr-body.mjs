// Markdown body for the "Version packages" pull request: each bumped
// package's old -> new version and its new changelog lines.
// Run after `rush version --bump`, in the repository root, before committing:
//   node scripts/version-pr-body.mjs            prints the body
// A package is "bumped" when its package.json version differs from HEAD's.
// Prints nothing and exits 0 when no version changed. Node 22+, stdlib only.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const TYPES = [
  ['major', 'Major changes'],
  ['minor', 'Minor changes'],
  ['patch', 'Patches'],
  ['dependency', 'Dependency updates'],
  ['none', 'Other'],
];

export function renderBody(bumps) {
  if (!bumps.length) return '';
  const out = [
    'Merging this pull request bumps the versions below. The Publish workflow then stages',
    'each new version on npm; approve the staged versions on npm with 2FA.',
    '',
    'Opened and refreshed by the Version workflow. Do not edit this branch by hand.',
    '',
  ];
  for (const { name, from, to, comments } of bumps) {
    out.push(`## ${name}: ${from} -> ${to}`, '');
    let any = false;
    for (const [type, title] of TYPES) {
      const lines = (comments[type] ?? []).map((c) => c.comment?.trim()).filter(Boolean);
      if (!lines.length) continue;
      any = true;
      out.push(`**${title}**`, '');
      for (const line of lines) out.push(`- ${line.replace(/\r?\n/g, '\n  ')}`);
      out.push('');
    }
    if (!any) out.push('_No changelog lines._', '');
  }
  const body = out.join('\n').trimEnd() + '\n';
  // GitHub caps a pull request body at 65536 characters.
  return body.length <= 60000
    ? body
    : body.slice(0, 60000) + '\n\n_Truncated. The full text is in each package CHANGELOG.md._\n';
}

export function collectBumps() {
  const files = git('diff', '--name-only', 'HEAD', '--', '*/package.json')
    .split('\n')
    .filter(Boolean);
  const bumps = [];
  for (const file of files.sort()) {
    const now = JSON.parse(readFileSync(file, 'utf8'));
    const before = JSON.parse(git('show', `HEAD:${file}`));
    if (now.version === before.version) continue;
    const changelog = file.replace(/package\.json$/, 'CHANGELOG.json');
    const entries = existsSync(changelog) ? JSON.parse(readFileSync(changelog, 'utf8')).entries : [];
    const entry = entries.find((e) => e.version === now.version);
    bumps.push({ name: now.name, from: before.version, to: now.version, comments: entry?.comments ?? {} });
  }
  return bumps;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.stdout.write(renderBody(collectBumps()));
}
