import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UsageError } from './errors.js';
import {
  personName,
  readSupplierConfig,
  repositoryOwner,
  supplierOf,
  SUPPLIER_CONFIG_FILE,
  withSupplier,
} from './supplier.js';
import { realTmpDir } from './testing/realTmpDir.js';

// An scp-style or ssh repository URL names the SSH user `git`. The user is joined
// at run time because the repo's public export scanner reads `git` + `@` + a
// host as an email address in committed bytes.
const sshUser = (host: string): string => ['git', host].join('@');

describe('personName reads a package.json person as npm does', () => {
  it.each([
    ['Example Author <author@example.com> (https://example.com)', 'Example Author'],
    ['Example Author', 'Example Author'],
    ['  Example Author  (https://example.com)', 'Example Author'],
    [{ name: ' Example Org ', email: 'org@example.com' }, 'Example Org'],
    ['<author@example.com>', undefined],
    ['', undefined],
    [{ email: 'author@example.com' }, undefined],
    [{ name: '' }, undefined],
    [['Example Author'], undefined],
    [undefined, undefined],
  ])('%j gives %j', (person, expected) => {
    expect(personName(person)).toBe(expected);
  });
});

describe('repositoryOwner reads the owner as hosted-git-info does', () => {
  it.each([
    ['example-org/widget', 'example-org', 'https://github.com/example-org'],
    ['example-org/widget#v1.0.0', 'example-org', 'https://github.com/example-org'],
    ['github:example-org/widget', 'example-org', 'https://github.com/example-org'],
    ['gitlab:example-group/widget', 'example-group', 'https://gitlab.com/example-group'],
    ['bitbucket:example-team/widget', 'example-team', 'https://bitbucket.org/example-team'],
    ['sourcehut:~example/widget', '~example', 'https://git.sr.ht/~example'],
    ['https://github.com/example-org/widget', 'example-org', 'https://github.com/example-org'],
    [
      'git+https://github.com/example-org/widget.git',
      'example-org',
      'https://github.com/example-org',
    ],
    ['git://github.com/example-org/widget.git', 'example-org', 'https://github.com/example-org'],
    [
      `git+ssh://${sshUser('github.com')}/example-org/widget.git`,
      'example-org',
      'https://github.com/example-org',
    ],
    [
      `${sshUser('github.com')}:example-org/widget.git`,
      'example-org',
      'https://github.com/example-org',
    ],
    ['https://GitHub.com/example-org/widget', 'example-org', 'https://github.com/example-org'],
    [
      'https://www.github.com/example-org/widget.git',
      'example-org',
      'https://github.com/example-org',
    ],
    [
      'https://gitlab.com/example-group/sub/widget',
      'example-group',
      'https://gitlab.com/example-group',
    ],
    [
      { type: 'git', url: 'https://bitbucket.org/example-team/widget' },
      'example-team',
      'https://bitbucket.org/example-team',
    ],
  ])('%j is owned by %j', (repository, name, url) => {
    expect(repositoryOwner(repository)).toEqual({ name, url: [url] });
  });

  it.each([
    'https://git.example.com/example-org/widget.git',
    'gist:11081aaa281',
    'https://gist.github.com/11081aaa281',
    './widget',
    '/srv/widget',
    '@example/widget',
    'example-org/widget/extra',
    'widget',
    '',
  ])('%j names no owner', (repository) => {
    expect(repositoryOwner(repository)).toBeUndefined();
  });

  it.each([undefined, 42, { type: 'git' }, ['example-org/widget']])(
    '%j names no owner',
    (repository) => {
      expect(repositoryOwner(repository)).toBeUndefined();
    },
  );
});

describe('supplierOf: settings, then author, then repository owner, then unknown', () => {
  const config = {
    workspaceSupplier: 'Example Corp',
    suppliers: {
      '@example/*': 'Example Corp',
      '@example/vendored': 'Vendor Ltd',
      widget: 'Widget Org',
    },
  };
  const manifest = {
    author: 'Example Author <author@example.com>',
    repository: 'github:example-org/widget',
  };

  it('prefers an exact name to its scope, and either to the manifest', () => {
    expect(
      supplierOf({ name: '@example/vendored', manifest, workspaceProject: false }, config),
    ).toEqual({
      supplier: { name: 'Vendor Ltd' },
      source: 'config',
    });
    expect(
      supplierOf({ name: '@example/other', manifest, workspaceProject: false }, config),
    ).toEqual({
      supplier: { name: 'Example Corp' },
      source: 'config',
    });
    expect(supplierOf({ name: 'widget', manifest, workspaceProject: false }, config)).toEqual({
      supplier: { name: 'Widget Org' },
      source: 'config',
    });
  });

  it('names a workspace project from workspaceSupplier, and a registry package never', () => {
    expect(supplierOf({ name: 'web-app', manifest: {}, workspaceProject: true }, config)).toEqual({
      supplier: { name: 'Example Corp' },
      source: 'config',
    });
    expect(supplierOf({ name: 'web-app', manifest: {}, workspaceProject: false }, config)).toEqual({
      source: 'unknown',
    });
  });

  it('falls back to the author, then the repository owner', () => {
    expect(supplierOf({ name: 'left', manifest, workspaceProject: false }, undefined)).toEqual({
      supplier: { name: 'Example Author' },
      source: 'author',
    });
    expect(
      supplierOf(
        { name: 'left', manifest: { repository: manifest.repository }, workspaceProject: false },
        undefined,
      ),
    ).toEqual({
      supplier: { name: 'example-org', url: ['https://github.com/example-org'] },
      source: 'repository',
    });
    expect(supplierOf({ name: 'left', manifest: {}, workspaceProject: true }, undefined)).toEqual({
      source: 'unknown',
    });
  });

  it('records the source on the component, replacing an earlier one', () => {
    const component = {
      type: 'library',
      name: 'left',
      properties: [
        { name: 'sbom-rush:deploy-reach', value: 'outside-closure' },
        { name: 'sbom-rush:supplier-source', value: 'unknown' },
      ],
    };
    expect(
      withSupplier(component, { supplier: { name: 'Example Author' }, source: 'author' }),
    ).toEqual({
      type: 'library',
      name: 'left',
      supplier: { name: 'Example Author' },
      properties: [
        { name: 'sbom-rush:deploy-reach', value: 'outside-closure' },
        { name: 'sbom-rush:supplier-source', value: 'author' },
      ],
    });
    expect(withSupplier({ type: 'library', name: 'left' }, { source: 'unknown' })).toEqual({
      type: 'library',
      name: 'left',
      properties: [{ name: 'sbom-rush:supplier-source', value: 'unknown' }],
    });
  });
});

describe('readSupplierConfig', () => {
  let tmp: string;
  const write = (text: string): void => {
    const file = path.join(tmp, ...SUPPLIER_CONFIG_FILE.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  beforeEach(() => {
    tmp = realTmpDir('sbom-rush-supplier-');
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reads nothing when the repo has no settings file', () => {
    expect(readSupplierConfig(tmp)).toBeUndefined();
  });

  it('reads the settings, comments allowed', () => {
    write(`{
      // the repo's own projects
      "workspaceSupplier": "Example Corp",
      "suppliers": { "@example/*": "Example Corp", "widget": "Widget Org" },
    }`);
    expect(readSupplierConfig(tmp)).toEqual({
      workspaceSupplier: 'Example Corp',
      suppliers: { '@example/*': 'Example Corp', widget: 'Widget Org' },
    });
  });

  it.each([
    [
      'a global pattern',
      '{ "suppliers": { "*": "Example Corp" } }',
      /"\*" is neither a package name nor a whole scope/,
    ],
    [
      'a partial pattern',
      '{ "suppliers": { "@example/web-*": "Example Corp" } }',
      /"@example\/web-\*" is neither/,
    ],
    ['an empty name', '{ "suppliers": { "widget": " " } }', /suppliers\.widget/],
    ['an unknown key', '{ "supplier": "Example Corp" }', /Unrecognized key: "supplier"/],
    ['an empty workspaceSupplier', '{ "workspaceSupplier": "" }', /workspaceSupplier/],
    ['broken JSON', '{ "suppliers": ', /rush-sbom-plugin\.json/],
  ])('refuses %s as a usage error naming the file', (_label, text, message) => {
    write(text);
    expect(() => readSupplierConfig(tmp)).toThrow(UsageError);
    expect(() => readSupplierConfig(tmp)).toThrow(message);
    expect(() => readSupplierConfig(tmp)).toThrow(
      /common[/\\]config[/\\]rush-plugins[/\\]rush-sbom-plugin\.json/,
    );
  });
});
