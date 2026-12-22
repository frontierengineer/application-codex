import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const failures = {
  network: 'npm error code ENOTFOUND\nnpm error syscall getaddrinfo\nnpm error errno ENOTFOUND\nnpm error network request to https://registry.npmjs.org/@agentclientprotocol%2fcodex-acp failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org\nnpm error network This is a problem related to network connectivity.\n',
  certificate: 'npm error code SELF_SIGNED_CERT_IN_CHAIN\nnpm error errno SELF_SIGNED_CERT_IN_CHAIN\nnpm error request to https://registry.npmjs.org/@agentclientprotocol%2fcodex-acp failed, reason: self-signed certificate in certificate chain\n',
  mirror: 'npm error code ETIMEDOUT\nnpm error network request to https://npm.example.internal/@agentclientprotocol%2fcodex-acp failed, reason: connect ETIMEDOUT 10.0.0.9:443\n',
  missing: 'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@agentclientprotocol%2fcodex-acp - Not found\n',
};
if (process.env.FAKE_NPM_FAIL) {
  process.stderr.write(failures[process.env.FAKE_NPM_FAIL] ?? failures.network);
  process.exit(1);
}
const prefix = args[args.indexOf('--prefix') + 1];
const specification = args[args.length - 1];
const at = specification.lastIndexOf('@');
const name = specification.slice(0, at);
const version = specification.slice(at + 1);
if (process.env.FAKE_NPM_LOG) writeFileSync(process.env.FAKE_NPM_LOG, JSON.stringify(args));
const adapter = join(prefix, 'node_modules', ...name.split('/'));
mkdirSync(join(adapter, 'dist'), { recursive: true });
writeFileSync(join(adapter, 'package.json'), JSON.stringify({ name, version, type: 'module', bin: { 'codex-acp': 'dist/index.js' } }));
copyFileSync(join(here, 'fake-adapter.mjs'), join(adapter, 'dist', 'index.js'));
if (!process.env.FAKE_NPM_NO_CODEX) {
  const codex = join(prefix, 'node_modules', '@openai', 'codex');
  mkdirSync(join(codex, 'bin'), { recursive: true });
  writeFileSync(join(codex, 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.179.0', type: 'module', bin: { codex: 'bin/codex.js' } }));
  copyFileSync(join(here, 'fake-codex.mjs'), join(codex, 'bin', 'codex.js'));
}
