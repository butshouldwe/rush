import { describe, expect, it } from 'vitest';
import { attestDeploy } from './deployBom.js';
import type { WorkspaceLockfile } from './lockfile.js';
import type { CdxBom } from './types.js';

/**
 * attestDeploy on its own, for layouts generateSbom's fixtures do not build:
 * a shipped project at the deploy folder itself.
 */

const STORE = 'common/temp/node_modules/.pnpm';
const MS_ROOT = `${STORE}/ms@2.1.3/node_modules/ms`;
const lockfile: WorkspaceLockfile = {
  file: 'common/temp/pnpm-lock.yaml',
  importers: {},
  packages: {},
  snapshots: {},
};
const closure: CdxBom = {
  bomFormat: 'CycloneDX',
  specVersion: '1.6',
  version: 1,
  metadata: {
    component: {
      type: 'application',
      name: 'app',
      version: '1.0.0',
      purl: 'pkg:npm/app@1.0.0',
      'bom-ref': 'pkg:npm/app@1.0.0',
    },
  },
  components: [
    {
      type: 'library',
      name: 'ms',
      version: '2.1.3',
      purl: 'pkg:npm/ms@2.1.3',
      'bom-ref': 'pkg:npm/ms@2.1.3',
    },
  ],
  dependencies: [],
};

describe('attestDeploy', () => {
  it.each(['.', ''])('gives an edge from a project at the deploy folder itself (path %j)', (at) => {
    const { bom, notes } = attestDeploy({
      closure,
      projects: [{ name: 'app', version: '1.0.0', workspaceDependencies: [], path: at }],
      deploy: {
        lockfile,
        rootsByKey: new Map([['ms@2.1.3', [MS_ROOT]]]),
        links: [{ kind: 'folderLink', linkPath: 'node_modules/ms', targetPath: MS_ROOT }],
        manifestOf: () => ({}),
        scenarioFile: '(test)',
      },
      linkOnDisk: () => true,
    });
    expect(notes).toEqual([]);
    expect(bom.dependencies).toEqual([
      { ref: 'pkg:npm/app@1.0.0', dependsOn: ['pkg:npm/ms@2.1.3'] },
      { ref: 'pkg:npm/ms@2.1.3', dependsOn: [] },
    ]);
  });
});
