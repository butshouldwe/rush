import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The vendored CycloneDX schemas are Apache-2.0 inside an MIT package. Apache-2.0 section 4 asks
// that recipients get the licence text, that a changed file says it was changed, and that the
// source's NOTICE travels with the files. schemas/NOTICE.md records each file's SHA-256, so an
// edit to a vendored schema fails here until the notice describes it.

const packageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const schemasDir = path.join(packageDir, 'schemas');
const notice = fs.readFileSync(path.join(schemasDir, 'NOTICE.md'), 'utf8');
const CHANGE_MARKER = 'Changed for @butshouldwe/rush-sbom-plugin';

// SHA-256 of the apache.org LICENSE-2.0.txt with every whitespace run made one space; the
// vendored copy differs from that file in whitespace only.
const APACHE_2_0_TEXT_SHA256 = '0ffddef9e48f8a09aed5caf2d44f7ba1c1be2d9b8e0a6f693b1635b2d5566645';

interface ProvenanceRow {
  file: string;
  library: string;
  shipped: string;
}

function provenanceRows(): ProvenanceRow[] {
  const row =
    /^\| `([^`]+\.schema\.json)` \| `[^`]+` \| `([0-9a-f]{64})` \| `([0-9a-f]{64})` \|$/gm;
  return [...notice.matchAll(row)].map(([, file = '', library = '', shipped = '']) => ({
    file,
    library,
    shipped,
  }));
}

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function rowFor(file: string): ProvenanceRow {
  const row = provenanceRows().find((candidate) => candidate.file === file);
  if (!row) throw new Error(`schemas/NOTICE.md has no provenance row for ${file}`);
  return row;
}

const vendored = fs
  .readdirSync(schemasDir)
  .filter((name) => name.endsWith('.schema.json'))
  .toSorted();

describe('schemas/NOTICE.md', () => {
  it('has one provenance row for each vendored schema', () => {
    expect(vendored.length).toBeGreaterThan(0);
    expect(provenanceRows().map((row) => row.file)).toEqual(vendored);
  });

  it.each(vendored)('records the SHA-256 that %s ships with', (file) => {
    expect(rowFor(file).shipped).toBe(sha256(fs.readFileSync(path.join(schemasDir, file))));
  });

  it.each(vendored)('says in the file and in the notice whether %s was changed', (file) => {
    const { library, shipped } = rowFor(file);
    const schema = JSON.parse(fs.readFileSync(path.join(schemasDir, file), 'utf8')) as {
      $comment?: string;
    };
    const changes = notice
      .split('\n## ')
      .find((section) => section.startsWith('Changes made here'));
    expect(changes).toBeDefined();
    if (library === shipped) {
      expect(schema.$comment ?? '').not.toContain(CHANGE_MARKER);
    } else {
      expect(schema.$comment ?? '').toContain(CHANGE_MARKER);
      expect(changes).toContain(`\`${file}\``);
    }
  });

  it("carries the source library's NOTICE", () => {
    expect(notice).toContain(
      [
        'CycloneDX JavaScript Library',
        'Copyright (c) OWASP Foundation. All Rights Reserved.',
        '',
        'This product includes software developed by the',
        'CycloneDX community (https://cyclonedx.org/).',
      ].join('\n'),
    );
  });
});

describe('the Apache-2.0 files ship in the package', () => {
  it('vendors the Apache License 2.0 text unchanged', () => {
    const text = fs.readFileSync(path.join(schemasDir, 'LICENSE-APACHE-2.0'), 'utf8');
    expect(sha256(text.split(/\s+/).filter(Boolean).join(' '))).toBe(APACHE_2_0_TEXT_SHA256);
  });

  it('publishes the whole schemas folder, notice and licence included', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as {
      files?: string[];
    };
    expect(manifest.files).toContain('schemas');
  });
});
