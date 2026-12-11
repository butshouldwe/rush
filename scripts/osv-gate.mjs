#!/usr/bin/env node
// OSV gate (OSS standard DEPS-OSV-SCAN-CI): fail on any known high or critical
// vulnerability published more than 60 days ago, and on any malicious-package
// entry, in the scanned lockfiles. Ignores live in osv-scanner.toml, scoped to
// one package version with a reason and an expiry; osv-scanner applies them
// before this script reads its JSON report.
//
// Usage: node scripts/osv-gate.mjs <osv-scanner-json> [--now <ISO date>]
// Exit: 0 pass, 1 blocking findings, 2 unreadable or malformed report.
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const GRACE_DAYS = 60;
const DAY = 24 * 60 * 60 * 1000;

export function severityOf(vuln) {
  const s = vuln?.database_specific?.severity;
  if (typeof s === 'string' && s.trim()) return s.trim().toUpperCase();
  return 'UNKNOWN';
}

export function findings(report) {
  if (!report || typeof report !== 'object' || !Array.isArray(report.results ?? [])) {
    throw new Error('report has no results array');
  }
  const out = [];
  for (const result of report.results ?? []) {
    const source = result?.source?.path ?? '?';
    for (const pkg of result?.packages ?? []) {
      const name = pkg?.package?.name;
      const version = pkg?.package?.version;
      for (const vuln of pkg?.vulnerabilities ?? []) {
        if (typeof vuln?.id !== 'string') throw new Error(`vulnerability without an id in ${name}`);
        out.push({ id: vuln.id, name, version, source, severity: severityOf(vuln), published: vuln.published });
      }
    }
  }
  return out;
}

// Blocking: malicious-package entries at once; high, critical or unrated
// (fail closed) once published more than GRACE_DAYS ago, or with no usable date.
export function blocking(finding, now) {
  if (finding.id.startsWith('MAL-')) return 'malicious package';
  if (!['HIGH', 'CRITICAL', 'UNKNOWN'].includes(finding.severity)) return null;
  const published = Date.parse(finding.published ?? '');
  if (Number.isNaN(published)) return `${finding.severity.toLowerCase()}, no publish date`;
  const age = Math.floor((now - published) / DAY);
  return age > GRACE_DAYS ? `${finding.severity.toLowerCase()}, known ${age} days` : null;
}

export function gate(report, now = Date.now()) {
  const all = findings(report);
  const blocked = [];
  for (const f of all) {
    const why = blocking(f, now);
    if (why) blocked.push({ ...f, why });
  }
  return { all, blocked };
}

function main(argv) {
  const file = argv[0];
  const nowAt = argv.indexOf('--now');
  const now = nowAt >= 0 ? Date.parse(argv[nowAt + 1]) : Date.now();
  if (!file || Number.isNaN(now)) {
    console.error('usage: osv-gate.mjs <osv-scanner-json> [--now <ISO date>]');
    return 2;
  }
  let result;
  try {
    result = gate(JSON.parse(readFileSync(file, 'utf8')), now);
  } catch (error) {
    console.error(`osv-gate: cannot read ${file}: ${error.message}`);
    return 2;
  }
  for (const f of result.all) {
    const mark = result.blocked.some((b) => b.id === f.id && b.name === f.name && b.version === f.version)
      ? 'BLOCK'
      : 'note ';
    console.log(`${mark} ${f.id} ${f.severity} ${f.name}@${f.version} (${f.source})`);
  }
  console.log(`osv-gate: ${result.all.length} finding(s), ${result.blocked.length} blocking`);
  return result.blocked.length ? 1 : 0;
}

// import.meta.url is URL-encoded and symlink-resolved, so compare it with the
// real path of the script as a file URL, not with the raw argv string.
const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  process.exitCode = main(process.argv.slice(2));
}
