import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { bench, describe } from 'vitest';
import {
  MODULES_MANIFEST,
  Rerooter,
  dropPrivateHoisting,
  findTemplateReferences,
  rewriteModulesManifest,
} from './hydrate.js';
import { classifyInstallFailure } from './installFailure.js';
import { listWorktrees } from './list.js';
import { TREE_HISTORY_DEPTH } from './proof.js';
import type { ProcessRunner } from './stages.js';
import { realTmpDir } from './testing/realTmpDir.js';
import {
  SYNTHETIC_EDGE_COUNT,
  SYNTHETIC_PROJECT_COUNT,
  SYNTHETIC_SPINE_HOPS,
  buildSyntheticMonorepo,
} from './testing/syntheticMonorepo.js';

// Speed of worktree listing, install-failure classification, and hydration post-checks:
// 1. `listWorktrees` over 50 registered worktrees against a 1,000-commit first-parent git history
// 2. `classifyInstallFailure` over a ~4 MiB noisy ANSI Rush/pnpm install failure log
// 3. `findTemplateReferences` + `rewriteModulesManifest` + `dropPrivateHoisting` over 400 importers
//    and 3,000 hoisted entries

const WORKTREE_COUNT = 50;
const HOISTED_ENTRY_COUNT = 3_000;
const TARGET_LOG_BYTES = 4 * 1024 * 1024;

const topology = buildSyntheticMonorepo();
const scratch = realTmpDir('rush-worktree-bench-');
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));

function hex40(seed: string): string {
  return createHash('sha1').update(seed).digest('hex');
}

// 1. Setup 50 registered sibling worktrees + 1,000-commit fake git history.
const repoRoot = path.join(scratch, 'monorepo');
const worktreesRoot = path.join(scratch, '.worktrees', 'monorepo');
const gitWorktreesAdmin = path.join(repoRoot, '.git', 'worktrees');
fs.mkdirSync(gitWorktreesAdmin, { recursive: true });
fs.mkdirSync(path.join(repoRoot, '.git', 'objects'), { recursive: true });
fs.writeFileSync(path.join(repoRoot, 'rush.json'), '{"rushVersion":"5.181.0","projects":[]}\n');

const targetCommitOid = hex40('main-tip-commit');
const targetTreeOid = hex40('main-tip-tree');

const historyCommits = Array.from({ length: TREE_HISTORY_DEPTH }, (_, depth) => ({
  oid: depth === 0 ? targetCommitOid : hex40(`main-commit-${depth}`),
  tree: depth === 0 ? targetTreeOid : hex40(`main-tree-${depth}`),
}));
const gitLogOutput = `${historyCommits.map((c) => `${c.oid} ${c.tree}`).join('\n')}\n`;

interface WorktreeSpec {
  readonly id: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly kind: 'ancestry' | 'squash-history' | 'merge-noop' | 'ahead';
}

const worktreeSpecs: WorktreeSpec[] = [];
const branchByPath = new Map<string, WorktreeSpec>();
const specByBranchRef = new Map<string, WorktreeSpec>();
const treeByCommitOid = new Map<string, string>([[targetCommitOid, targetTreeOid]]);
for (const entry of historyCommits) {
  treeByCommitOid.set(entry.oid, entry.tree);
}

for (let i = 0; i < WORKTREE_COUNT; i++) {
  const id = `wt-${String(i).padStart(2, '0')}`;
  const branch = `feat/task-${String(i).padStart(2, '0')}`;
  const wtPath = path.join(worktreesRoot, 'feat', `task-${String(i).padStart(2, '0')}`);
  const adminDir = path.join(gitWorktreesAdmin, id);
  fs.mkdirSync(wtPath, { recursive: true });
  fs.mkdirSync(adminDir, { recursive: true });
  const dotGitFile = path.join(wtPath, '.git');
  fs.writeFileSync(dotGitFile, `gitdir: ${adminDir}\n`);
  fs.writeFileSync(path.join(adminDir, 'gitdir'), `${dotGitFile}\n`);
  fs.writeFileSync(path.join(adminDir, 'commondir'), '../..\n');

  // Exercise all proof tiers across the 50 worktrees:
  // - 0..19: ancestry merged (tier 1)
  // - 20..39: squash-merged in first-parent history at depths 25..975 (tier 2, 1,000-commit scan)
  // - 40..44: three-way merge-tree noop (tier 3)
  // - 45..49: unmerged ahead branches (kept)
  const kind: WorktreeSpec['kind'] =
    i < 20 ? 'ancestry' : i < 40 ? 'squash-history' : i < 45 ? 'merge-noop' : 'ahead';
  const commitOid = hex40(`branch-commit-${i}`);
  const squashDepth = 25 + (i - 20) * 48;
  const treeOid =
    kind === 'squash-history'
      ? historyCommits[Math.min(squashDepth, TREE_HISTORY_DEPTH - 1)]!.tree
      : hex40(`branch-tree-${i}`);

  treeByCommitOid.set(commitOid, treeOid);
  const spec: WorktreeSpec = { id, branch, worktreePath: wtPath, commitOid, treeOid, kind };
  worktreeSpecs.push(spec);
  branchByPath.set(wtPath, spec);
  specByBranchRef.set(`refs/heads/${branch}`, spec);
}

const porcelainBlocks = [
  `worktree ${repoRoot}\nHEAD ${targetCommitOid}\nbranch refs/heads/main\n`,
  ...worktreeSpecs.map(
    (w) => `worktree ${w.worktreePath}\nHEAD ${w.commitOid}\nbranch refs/heads/${w.branch}\n`,
  ),
];
const porcelainOutput = `${porcelainBlocks.join('\n')}\n`;

// `git config --null --get-regexp` uses a newline between key and value and a NUL
// after each record. Git lowercases variable names but preserves the branch subsection.
const recordedBasesOutput = worktreeSpecs
  .map(
    ({ branch }) =>
      `branch.${branch}.worktreebase\norigin/main\0branch.${branch}.worktreebaseoid\n${targetCommitOid}\0`,
  )
  .join('');

const fakeGitExec: ProcessRunner = (bin, args, cwd) => {
  if (bin !== 'git') throw new Error(`unexpected binary: ${bin}`);

  if (args[0] === 'worktree' && args[1] === 'list') {
    return { status: 0, stdout: porcelainOutput, stderr: '' };
  }
  if (
    args.length === 5 &&
    args[0] === 'config' &&
    args[1] === '--local' &&
    args[2] === '--null' &&
    args[3] === '--get-regexp' &&
    args[4] === '^branch\\..*\\.worktreebase(oid)?$'
  ) {
    return { status: 0, stdout: recordedBasesOutput, stderr: '' };
  }
  if (args[0] === 'config' && args.includes('--get')) {
    const key = args[args.length - 1] ?? '';
    if (key.endsWith('.worktreeBase')) return { status: 0, stdout: 'origin/main\n', stderr: '' };
    if (key.endsWith('.worktreeBaseOid')) {
      return { status: 0, stdout: `${targetCommitOid}\n`, stderr: '' };
    }
    return { status: 1, stdout: '', stderr: '' };
  }
  if (args[0] === 'symbolic-ref' && args[2] === 'HEAD') {
    const wt = branchByPath.get(cwd);
    if (wt) return { status: 0, stdout: `refs/heads/${wt.branch}\n`, stderr: '' };
    return { status: 0, stdout: 'refs/heads/main\n', stderr: '' };
  }
  if (args[0] === 'status' && args[1] === '--porcelain') {
    return { status: 0, stdout: '', stderr: '' };
  }
  if (args[0] === 'remote') {
    return { status: 0, stdout: 'origin\n', stderr: '' };
  }
  if (args[0] === 'check-ref-format') {
    return { status: 0, stdout: '', stderr: '' };
  }
  if (args[0] === 'rev-parse') {
    if (args.includes('--git-path')) {
      const what = args[args.length - 1] ?? '';
      return { status: 0, stdout: `.git/${what}\n`, stderr: '' };
    }
    if (args.includes('--symbolic-full-name')) {
      const ref = args[args.length - 1] ?? '';
      if (ref === 'origin/main' || ref === 'refs/remotes/origin/main') {
        return { status: 0, stdout: 'refs/remotes/origin/main\n', stderr: '' };
      }
      if (ref.startsWith('refs/heads/')) return { status: 0, stdout: `${ref}\n`, stderr: '' };
      return { status: 1, stdout: '', stderr: '' };
    }
    const target = args[args.length - 1] ?? '';
    if (target === 'HEAD^{commit}') {
      const wt = branchByPath.get(cwd);
      return { status: 0, stdout: `${wt ? wt.commitOid : targetCommitOid}\n`, stderr: '' };
    }
    if (target === 'refs/remotes/origin/main^{commit}' || target === 'origin/main^{commit}') {
      return { status: 0, stdout: `${targetCommitOid}\n`, stderr: '' };
    }
    if (target.endsWith('^{commit}')) {
      const ref = target.slice(0, -'^{commit}'.length);
      const spec = specByBranchRef.get(ref);
      if (spec) return { status: 0, stdout: `${spec.commitOid}\n`, stderr: '' };
    }
    if (target.endsWith('^{tree}')) {
      const oid = target.slice(0, -'^{tree}'.length);
      const tree = treeByCommitOid.get(oid);
      if (tree) return { status: 0, stdout: `${tree}\n`, stderr: '' };
    }
    const spec = specByBranchRef.get(target);
    if (spec) return { status: 0, stdout: `${spec.commitOid}\n`, stderr: '' };
    return { status: 1, stdout: '', stderr: '' };
  }
  if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
    const commitOid = args[2] ?? '';
    const matched = worktreeSpecs.find((w) => w.commitOid === commitOid);
    return { status: matched?.kind === 'ancestry' ? 0 : 1, stdout: '', stderr: '' };
  }
  if (args[0] === 'log') {
    return { status: 0, stdout: gitLogOutput, stderr: '' };
  }
  if (args[0] === 'merge-tree') {
    const commitOid = args[args.length - 1] ?? '';
    const matched = worktreeSpecs.find((w) => w.commitOid === commitOid);
    const outTree =
      matched?.kind === 'merge-noop' ? targetTreeOid : hex40(`merged-diff-${commitOid}`);
    return { status: 0, stdout: `${outTree}\n`, stderr: '' };
  }
  throw new Error(`unexpected git args: ${args.join(' ')}`);
};

// 2. Build deterministic ~4 MiB ANSI-colored noisy Rush/pnpm install failure log.
function buildNoisyFailureLog(targetBytes: number): string {
  const chunks: string[] = [
    '\u001B[1mRush Multi-Project Build Tool 5.181.0\u001B[22m - https://rushjs.io',
    'Starting "rush install"',
    'Running "pnpm install" in /work/monorepo/common/temp',
  ];
  let size = chunks.reduce((sum, line) => sum + line.length + 1, 0);
  let index = 0;
  while (size < targetBytes) {
    const line =
      index % 17 === 0
        ? `\u001B[33mWARN\u001B[39m deprecated transitive-pkg-${index % 250}@1.4.${index % 9}: legacy API surface in workspace resolution`
        : `\u001B[36mProgress:\u001B[39m resolved ${index + 100}, reused ${index + 80}, downloaded ${index % 20}, added ${index}, fetching @acme/pkg-${index % 400} tarball metadata...`;
    chunks.push(line);
    size += line.length + 1;
    index += 1;
  }
  chunks.push(
    "\u001B[31mERR_PNPM_ENOTEMPTY\u001B[39m ENOTEMPTY: directory not empty, rename '/store/v10/links/@acme/design-system_tmp' -> '/store/v10/links/@acme/design-system'",
    'The command failed:',
    '  /home/runner/.rush/node-v22/pnpm-12.6.0/bin/pnpm.cjs install',
    'ERROR: Process exited with code 1',
  );
  return `${chunks.join('\n')}\n`;
}

const noisyFailureLog = buildNoisyFailureLog(TARGET_LOG_BYTES);

// 3. Setup 400-importer + 3,000-hoisted-entry hydration fixture.
const templateDir = path.join(scratch, 'monorepo', '.git', 'rush-worktree-template', 'template');
const hydratedWorktree = path.join(worktreesRoot, 'feat', 'hydrated-bench');
const globalStoreLinks = path.join(scratch, 'pnpm-store', 'v10', 'links');
fs.mkdirSync(globalStoreLinks, { recursive: true });

const templateModules = path.join(templateDir, 'common', 'temp', 'node_modules');
const worktreeModules = path.join(hydratedWorktree, 'common', 'temp', 'node_modules');
fs.mkdirSync(path.join(templateModules, '.bin'), { recursive: true });
fs.mkdirSync(path.join(templateModules, '.pnpm', 'node_modules', '.bin'), { recursive: true });
fs.mkdirSync(path.join(worktreeModules, '.bin'), { recursive: true });
fs.mkdirSync(path.join(worktreeModules, '.pnpm', 'node_modules', '.bin'), { recursive: true });

const workspaceYamlLines = ['packages:'];
for (const project of topology.projects) {
  const rel = path.posix.relative('common/temp', project.projectFolder);
  workspaceYamlLines.push(`  - '${rel}'`);
  const wtBin = path.join(hydratedWorktree, project.projectFolder, 'node_modules', '.bin');
  fs.mkdirSync(wtBin, { recursive: true });
  fs.writeFileSync(
    path.join(hydratedWorktree, project.projectFolder, 'node_modules', '.pnpm-sync.json'),
    `{"store":"${globalStoreLinks}","checkout":"${hydratedWorktree}"}\n`,
  );
  fs.writeFileSync(
    path.join(wtBin, 'tsdown'),
    `#!/bin/sh\nexport NODE_PATH="${hydratedWorktree}/common/temp/node_modules/.pnpm/node_modules"\n`,
  );
}
const workspaceYaml = `${workspaceYamlLines.join('\n')}\n`;
fs.writeFileSync(path.join(templateDir, 'common', 'temp', 'pnpm-workspace.yaml'), workspaceYaml);
fs.writeFileSync(
  path.join(hydratedWorktree, 'common', 'temp', 'pnpm-workspace.yaml'),
  workspaceYaml,
);
fs.writeFileSync(path.join(templateModules, '.pnpm', 'node_modules', 'marker.js'), 'export {};\n');
fs.writeFileSync(path.join(worktreeModules, '.pnpm', 'node_modules', 'marker.js'), 'export {};\n');
fs.writeFileSync(
  path.join(worktreeModules, '.pnpm-workspace-state-v1.json'),
  JSON.stringify({ projects: topology.projects.map((p) => p.projectFolder) }),
);

const baseHoistedDependencies: Record<string, Record<string, string>> = {};
for (let i = 0; i < HOISTED_ENTRY_COUNT; i++) {
  const depPath = `@reg/hoist-${String(i).padStart(4, '0')}@1.0.0`;
  baseHoistedDependencies[depPath] = {
    [`@reg/hoist-${String(i).padStart(4, '0')}`]: i % 3 === 0 ? 'public' : 'private',
  };
}

function buildManifestPayload(): Record<string, unknown> {
  const hoisted: Record<string, Record<string, string>> = {};
  for (const [k, v] of Object.entries(baseHoistedDependencies)) {
    hoisted[k] = { ...v };
  }
  return {
    nodeLinker: 'isolated',
    storeDir: path.join(scratch, 'pnpm-store', 'v10'),
    virtualStoreDir: path.relative(templateModules, globalStoreLinks),
    hoistedDependencies: hoisted,
  };
}

const baseManifestJson = `${JSON.stringify(buildManifestPayload(), null, 2)}\n`;
fs.writeFileSync(path.join(templateModules, MODULES_MANIFEST), baseManifestJson);
fs.writeFileSync(path.join(worktreeModules, MODULES_MANIFEST), baseManifestJson);
const rerooter = new Rerooter(templateDir, hydratedWorktree);

function expectEqual(actual: unknown, expected: unknown, what: string): void {
  if (actual !== expected) {
    throw new Error(`${what}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

expectEqual(topology.projects.length, SYNTHETIC_PROJECT_COUNT, 'project count');
expectEqual(topology.edgeCount, SYNTHETIC_EDGE_COUNT, 'workspace edge count');
expectEqual(topology.maxDepth, SYNTHETIC_SPINE_HOPS, 'max DAG depth');

const initialList = listWorktrees(repoRoot, { offline: true }, fakeGitExec);
expectEqual(initialList.ok, true, 'listWorktrees ok');
expectEqual(initialList.worktrees.length, WORKTREE_COUNT, 'listed worktree count');
expectEqual(
  initialList.worktrees.filter((w) => w.removal.removable).length,
  45,
  'removable worktrees (20 ancestry + 20 squash + 5 merge-noop)',
);

const initialClassified = classifyInstallFailure(noisyFailureLog);
expectEqual(initialClassified.class, 'store', 'classified failure class');
if (Buffer.byteLength(noisyFailureLog, 'utf8') < TARGET_LOG_BYTES) {
  throw new Error('noisyFailureLog smaller than 4 MiB target');
}

const initialRefs = findTemplateReferences(hydratedWorktree, templateDir);
expectEqual(initialRefs.count, 0, 'template leaks after clean hydration');
if (initialRefs.checked < 800) {
  throw new Error(`expected >= 800 checked hydration files, got ${initialRefs.checked}`);
}

describe('list', () => {
  bench(`listWorktrees over ${WORKTREE_COUNT} registered worktrees against a ${TREE_HISTORY_DEPTH}-commit git history`, () => {
    const res = listWorktrees(repoRoot, { offline: true }, fakeGitExec);
    if (!res.ok || res.worktrees.length !== WORKTREE_COUNT) {
      throw new Error('listWorktrees benchmark invariant failed');
    }
  });
});

describe('installFailure', () => {
  bench('classifyInstallFailure over a 4 MiB noisy pnpm/Rush failure log', () => {
    const res = classifyInstallFailure(noisyFailureLog);
    if (res.class !== 'store') throw new Error(`unexpected class ${res.class}`);
  });
});

describe('hydrate', () => {
  bench(`findTemplateReferences + rewriteModulesManifest + dropPrivateHoisting (${SYNTHETIC_PROJECT_COUNT} importers, ${HOISTED_ENTRY_COUNT} hoisted entries)`, () => {
    const manifestCopy = buildManifestPayload();
    if (!dropPrivateHoisting(manifestCopy)) throw new Error('expected private entries dropped');
    fs.writeFileSync(path.join(worktreeModules, MODULES_MANIFEST), baseManifestJson);
    rewriteModulesManifest(templateModules, worktreeModules, rerooter);
    const refs = findTemplateReferences(hydratedWorktree, templateDir);
    if (refs.count !== 0) throw new Error(`found ${refs.count} template references`);
  });
});
