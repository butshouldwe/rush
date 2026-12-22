// Preloaded only for `npm trust list`. Listen to npm's proc-log output events
// without redirecting its terminal streams. In text mode npm emits an explicit
// empty-list message and one multiline record per publisher (npm 11.15+).
const { writeFileSync } = require('node:fs');

const [, , command, action, name] = process.argv;
if (command === 'trust' && action === 'list') {
  const records = [];
  process.on('output', (level, text) => {
    if (level !== 'standard' || text === undefined || text === '') return;
    // npm displays the browser prompt on the same channel. Do not save its URL.
    if (typeof text === 'string' && /^(Authenticate your account at|Browser unavailable\. Please open the URL manually):\nhttps?:\/\/[^\n]+$/.test(text)) return;
    records.push(text);
  });

  process.on('exit', (code) => {
    if (code !== 0 || records.length === 0) return;
    const [record] = records;
    let state;
    if (records.length === 1 && record === `No trust configurations found for package (${name})`) {
      state = 'absent';
    } else if (records.every((row) => typeof row === 'string' && /^type: \S+\n/.test(row))) {
      const fields = record.split('\n');
      const expected = [
        'type: github',
        `repository: ${process.env.NPM_TRUST_REPOSITORY}`,
        `file: ${process.env.NPM_TRUST_FILE}`,
        `environment: ${process.env.NPM_TRUST_ENVIRONMENT}`,
        'permissions: stage publish',
      ];
      state = records.length === 1 && fields.length === expected.length + 1 &&
        expected.every((field) => fields.includes(field)) && fields.some((field) => /^id: \S+$/.test(field))
        ? 'match' : 'different';
    } else {
      return;
    }
    writeFileSync('trust-result', `${state}\n`);
  });
}
