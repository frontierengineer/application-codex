export const launcherScript = `// Written by Frontier's Codex Runtime. Starts the Codex ACP adapter and passes
// ACP between it and the Worker untouched, except that it adds the session's
// instructions and its folder of Skills to session/new, session/load,
// session/resume and session/fork. While it runs it holds the folder of
// Skills the session was handed, which the Runtime removes once nothing
// holds it.
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const launch = JSON.parse(process.env.FRONTIER_CODEX_LAUNCH ?? '{}');
delete process.env.FRONTIER_CODEX_LAUNCH;
hold(launch.hold);
const methods = new Set(['session/new', 'session/load', 'session/resume', 'session/fork']);
const instructions = typeof launch.instructions === 'string' && launch.instructions !== '' ? launch.instructions : null;
const directories = Array.isArray(launch.directories) ? launch.directories : [];
const child = spawn(launch.command, launch.args ?? [], { stdio: ['pipe', 'inherit', 'inherit'], env: process.env });

function hold(folder) {
  if (typeof folder !== 'string') return;
  const held = join(folder, String(process.pid));
  try {
    mkdirSync(folder, { recursive: true });
    writeFileSync(held, '');
  } catch {
    return;
  }
  process.on('exit', () => {
    try {
      rmSync(held, { force: true });
    } catch {}
  });
}

function plain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rewrite(line) {
  if ((instructions === null && directories.length === 0) || !line.includes('"method"')) return line;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return line;
  }
  if (!plain(message) || !methods.has(message.method) || !plain(message.params)) return line;
  const params = message.params;
  if (instructions !== null) {
    const theirs = plain(params.systemPrompt) && params.systemPrompt.mode === 'append' && Array.isArray(params.systemPrompt.content) ? params.systemPrompt.content : [];
    params.systemPrompt = { mode: 'append', content: [...theirs, { type: 'text', text: instructions }] };
  }
  if (directories.length > 0) {
    const theirs = Array.isArray(params.additionalDirectories) ? params.additionalDirectories : [];
    params.additionalDirectories = [...new Set([...theirs, ...directories])];
  }
  return JSON.stringify(message);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  let flowing = true;
  while ((newline = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    flowing = child.stdin.write(rewrite(line) + '\\n') && flowing;
  }
  if (!flowing) {
    process.stdin.pause();
    child.stdin.once('drain', () => process.stdin.resume());
  }
});
process.stdin.on('end', () => {
  if (buffer.length > 0) child.stdin.write(rewrite(buffer));
  child.stdin.end();
});
child.stdin.on('error', () => undefined);
child.on('error', (error) => {
  process.stderr.write('The Codex ACP adapter could not start: ' + error.message + '\\n');
  process.exit(127);
});
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
`;
