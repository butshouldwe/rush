// Version the published packages from their change files, the same way on a
// maintainer's machine and in the Version workflow. Node 22+, no third-party
// imports.
//
//   node scripts/version-bump.mjs [--summary <file>]
//
// With no change files pending it prints "nothing to release" and exits 0.
// Otherwise it:
//   1. records every published project's version from its package.json;
//   2. runs `rush version --bump` without --target-branch: Rush rewrites
//      package.json, CHANGELOG.json and CHANGELOG.md, deletes the change files
//      of the packages it releases, and runs no git command (every git step is
//      a dry run without a target branch);
//   3. checks the result: the only change files left are "none" files for
//      packages this release does not bump (Rush keeps those until that
//      package's next release), every project whose change files ask for a
//      bump moved to a higher version, and no other project moved;
//   4. drops each .public-export-emails record scoped to common/changes/ that
//      no file under its prefix still needs, because the export check refuses
//      an unused record and the change files that used it are gone. A record
//      marked "may_be_unused": true stays: the check accepts it unused, so the
//      next change file with that address needs no edit;
//   5. prints the release table as Markdown, and appends it to --summary.
// It commits nothing. The working tree must be clean when it starts.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const CHANGES_DIR = 'common/changes';
export const EMAIL_POLICY = '.public-export-emails';
const BUMP_ORDER = ['none', 'patch', 'minor', 'major'];

/** JSON with comments, as rush.json allows: comments outside strings are removed. */
export function parseJsonc(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) throw new Error('unterminated comment');
      i = end + 2;
    } else {
      out += ch;
      i++;
    }
  }
  return JSON.parse(out);
}

/** The projects rush.json publishes: name and folder. */
export function publishedProjects(rushJsonText) {
  return parseJsonc(rushJsonText)
    .projects.filter((p) => p.shouldPublish === true || p.versionPolicyName)
    .map((p) => ({ name: p.packageName, folder: p.projectFolder }));
}

function walk(dir) {
  if (!existsSync(dir)) return [];
  const files = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) files.push(...walk(full));
    else files.push(full);
  }
  return files;
}

/** The largest bump each package's pending change files ask for. */
export function pendingBumps(changeFiles) {
  const bumps = new Map();
  for (const file of changeFiles) {
    for (const change of file.changes ?? []) {
      const type = change.type;
      if (!BUMP_ORDER.includes(type)) throw new Error(`unknown change type "${type}" for ${change.packageName}`);
      const current = bumps.get(change.packageName) ?? 'none';
      bumps.set(change.packageName, BUMP_ORDER.indexOf(type) > BUMP_ORDER.indexOf(current) ? type : current);
    }
  }
  return bumps;
}

function compareVersions(a, b) {
  const parse = (v) => {
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
    if (!m) throw new Error(`not a release version: ${v}`);
    return m.slice(1).map(Number);
  };
  const [x, y] = [parse(a), parse(b)];
  for (let k = 0; k < 3; k++) if (x[k] !== y[k]) return x[k] - y[k];
  return 0;
}

/**
 * Check a bump: every package with a non-"none" bump moved up, nothing else
 * moved. Returns the release rows; throws on any other outcome.
 */
export function checkBump(before, after, bumps) {
  const rows = [];
  const problems = [];
  for (const [name, from] of before) {
    const to = after.get(name);
    const bump = bumps.get(name) ?? 'none';
    if (to === undefined) problems.push(`${name}: no version after the bump`);
    else if (bump === 'none') {
      if (to !== from) problems.push(`${name}: moved ${from} → ${to} without a change file asking for it`);
    } else if (compareVersions(to, from) <= 0) problems.push(`${name}: change files ask for ${bump}, but it is still ${to}`);
    else rows.push({ name, from, to, bump });
  }
  for (const name of bumps.keys()) {
    if (!before.has(name)) problems.push(`${name}: has change files but is not a published project`);
  }
  if (problems.length) throw new Error(`rush version --bump gave an unexpected result:\n  ${problems.join('\n  ')}`);
  return rows;
}

/**
 * The change files left after `rush version --bump` that it should have
 * consumed. Rush deletes a change file only when every package it names had
 * its changelog updated, so a file whose changes are all "none" and name only
 * packages this release does not bump stays until one of them is released
 * (Rush: "none - for changes that do not need an immediate release"). Any
 * other file left is a failed bump. `bumped` holds the released package names.
 */
export function unexpectedLeftovers(leftFiles, bumped) {
  return leftFiles.filter((file) =>
    (file.changes ?? []).some((change) => change.type !== 'none' || bumped.has(change.packageName)),
  );
}

/**
 * Drop each email record scoped to common/changes/ that no remaining file
 * needs, unless it is marked "may_be_unused": true. `files` maps a
 * repo-relative path to its text. Other records are kept as they are, byte
 * for byte.
 */
export function pruneEmailPolicy(policyText, files) {
  const kept = [];
  const dropped = [];
  for (const line of policyText.split('\n')) {
    if (line.trim() === '') {
      kept.push(line);
      continue;
    }
    const record = JSON.parse(line);
    const scoped = typeof record.prefix === 'string' && record.prefix.startsWith(`${CHANGES_DIR}/`);
    if (!scoped || record.may_be_unused === true) {
      kept.push(line);
      continue;
    }
    const needle = `${record.local}@`;
    const domain = String(record.domain).toLowerCase();
    const used = [...files].some(
      ([name, text]) =>
        name.startsWith(record.prefix) &&
        name.endsWith(record.suffix ?? '') &&
        !(record.exclude && name.includes(record.exclude)) &&
        text.split(needle).slice(1).some((rest) => rest.toLowerCase().startsWith(domain)),
    );
    if (used) kept.push(line);
    else dropped.push(line);
  }
  return { text: kept.join('\n'), dropped };
}

export function renderTable(rows) {
  const lines = ['| Package | Version | Bump |', '| --- | --- | --- |'];
  for (const r of rows) lines.push(`| \`${r.name}\` | ${r.from} → ${r.to} | ${r.bump} |`);
  return `${lines.join('\n')}\n`;
}

function readVersions(root, projects) {
  return new Map(
    projects.map((p) => [p.name, JSON.parse(readFileSync(join(root, p.folder, 'package.json'), 'utf8')).version]),
  );
}

function readChangeFiles(root) {
  return walk(join(root, CHANGES_DIR))
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ ...JSON.parse(readFileSync(f, 'utf8')), path: relative(root, f).split(sep).join('/') }));
}

function main(argv) {
  const summaryIndex = argv.indexOf('--summary');
  const summary = summaryIndex < 0 ? undefined : argv[summaryIndex + 1];
  if (summaryIndex >= 0 && !summary) throw new Error('--summary needs a file');
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
  if (dirty.trim()) throw new Error(`the working tree must be clean:\n${dirty}`);

  const projects = publishedProjects(readFileSync(join(root, 'rush.json'), 'utf8'));
  const bumps = pendingBumps(readChangeFiles(root));
  if (![...bumps.values()].some((b) => b !== 'none')) {
    console.log('nothing to release: no change file asks for a version bump');
    return;
  }
  const before = readVersions(root, projects);
  execFileSync(process.execPath, [join(root, 'common/scripts/install-run-rush.js'), 'version', '--bump'], {
    cwd: root,
    stdio: 'inherit',
  });
  const left = readChangeFiles(root);
  const bumped = new Set([...bumps].filter(([, bump]) => bump !== 'none').map(([name]) => name));
  const unexpected = unexpectedLeftovers(left, bumped);
  if (unexpected.length) {
    throw new Error(
      `rush version --bump left ${unexpected.length} change file(s) behind:\n  ${unexpected.map((f) => f.path).join('\n  ')}`,
    );
  }
  if (left.length) {
    console.log(`kept ${left.length} "none" change file(s) for packages this release does not bump`);
  }
  const rows = checkBump(before, readVersions(root, projects), bumps);

  const policyPath = join(root, EMAIL_POLICY);
  if (existsSync(policyPath)) {
    const files = new Map(
      walk(join(root, CHANGES_DIR)).map((f) => [relative(root, f).split(sep).join('/'), readFileSync(f, 'utf8')]),
    );
    const { text, dropped } = pruneEmailPolicy(readFileSync(policyPath, 'utf8'), files);
    if (dropped.length) {
      writeFileSync(policyPath, text);
      console.log(`${EMAIL_POLICY}: dropped ${dropped.length} record(s) that only change files used`);
    }
  }

  const table = renderTable(rows);
  process.stdout.write(table);
  if (summary) appendFileSync(summary, `### Versions\n\n${table}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

