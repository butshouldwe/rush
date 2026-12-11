import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Tests drive throwaway git repositories. When the suite itself runs from a
// git hook, git exports GIT_DIR, GIT_INDEX_FILE and friends, which would point
// every child git at the outer repository; and a developer's global config may
// sign commits or install hooks. Scrub both once, for the whole run.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('GIT_')) delete process.env[key];
}
const emptyConfig = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'rush-oxfmt-gitconfig-')),
  'config',
);
fs.writeFileSync(emptyConfig, '');
process.env.GIT_CONFIG_GLOBAL = emptyConfig;
process.env.GIT_CONFIG_NOSYSTEM = '1';
