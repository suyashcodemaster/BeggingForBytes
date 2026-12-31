import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

const git = (...args) => execFileSync('git', args, { maxBuffer: 32 * 1024 * 1024 });
const env = existsSync('.env.local') ? parseEnv(readFileSync('.env.local', 'utf8')) : {};
const secrets = Object.entries(env)
  .filter(([key, value]) => /SECRET|DATABASE_URL|ENC_KEY|ACCESS_KEY/.test(key) && value.length >= 12)
  .map(([, value]) => Buffer.from(value));
const pattern =
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|(?:ghp_|github_pat_|GOCSPX-)[a-zA-Z0-9_-]{22,}|postgres(?:ql)?:\/\/[^:\s/@]+:[^@\s]+@|X-Amz-Signature=[a-f0-9]{64}/i;
let checked = 0;
function scan(bytes, label) {
  checked++;
  if (secrets.some((secret) => bytes.includes(secret)) || pattern.test(bytes.toString('utf8'))) {
    throw new Error('Potential credential found in ' + label + '. Inspect locally. Values redacted.');
  }
}

const paths = git('ls-files', '-z').toString().split('\0').filter(Boolean);
for (const path of paths) {
  if (/(^|\/)(client_secret.*\.json|\.env(?!\.example)|.*\.(pem|pfx|key))/.test(path)) {
    throw new Error('Private file is tracked. Remove it from the index.');
  }
  if (existsSync(path)) scan(readFileSync(path), path);
}
if (existsSync('.next/static')) {
  for (const file of readdirSync('.next/static', { recursive: true })) {
    if (/\.(js|css|map)$/.test(file)) scan(readFileSync(join('.next/static', file)), 'browser bundle');
  }
}
if (process.argv.includes('--history')) {
  const objects = git('rev-list', '--objects', '--all')
    .toString()
    .trim()
    .split('\n')
    .map((line) => line.split(' ')[0]);
  const history = execFileSync('git', ['cat-file', '--batch'], {
    input: objects.join('\n') + '\n',
    maxBuffer: 128 * 1024 * 1024,
  });
  scan(history, 'Git history');
}
console.log(
  'PASS credential scan across',
  checked,
  'inputs. Configured secret values checked:',
  secrets.length
);
