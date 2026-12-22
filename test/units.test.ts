import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ask } from '../src/appserver.ts';
import { agentName, isEmptyDefinition, parseAgentDefinition } from '../src/definition.ts';
import { realMachine } from '../src/machine.ts';
import { toRuntimeModels } from '../src/models.ts';

const t = (token: string): string => token;

test('an agent definition is read from its front matter and body', () => {
  const definition = parseAgentDefinition('---\r\nname: "Planner"\r\ndescription: Plans work\r\ntools: [Read, "Grep"]\r\ndisallowed-tools: Bash\r\nmodel: inherit\r\n---\r\n\r\nPlan first.\r\n');
  assert.deepEqual(definition, {
    name: 'Planner',
    description: 'Plans work',
    tools: ['Read', 'Grep'],
    disallowedTools: ['Bash'],
    model: 'inherit',
    body: 'Plan first.',
  });
  assert.equal(agentName(definition), 'planner');
  assert.equal(parseAgentDefinition('Just instructions.').body, 'Just instructions.');
  assert.equal(isEmptyDefinition(parseAgentDefinition('')), true);
});

test('models outside a GPT family keep their own name, repeated ids are listed once, and a family is ordered newest first', () => {
  const models = toRuntimeModels([
    { id: 'gpt-6-sol', displayName: 'GPT-6-Sol' },
    { id: 'my-gateway-model', displayName: 'Gateway model' },
    { id: 'gpt-6.10-sol', displayName: 'GPT-6.10-Sol' },
    { id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol' },
    { id: 'gpt-6-sol', displayName: 'GPT-6-Sol' },
    { id: 'unnamed' },
    { id: '' },
  ], t);
  assert.deepEqual(models, [
    { label: 'GPT Sol', versions: [{ id: 'gpt-6.10-sol', label: 'GPT-6.10-Sol' }, { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' }, { id: 'gpt-6-sol', label: 'GPT-6-Sol' }] },
    { label: 'Gateway model', versions: [{ id: 'my-gateway-model', label: 'Gateway model' }] },
    { label: 'unnamed', versions: [{ id: 'unnamed', label: 'unnamed' }] },
  ]);
});

const server = (script: string) => ({ command: process.execPath, args: ['-e', script] });
const answering = `
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\\n')) >= 0) {
    const message = JSON.parse(buffer.slice(0, newline));
    buffer = buffer.slice(newline + 1);
    if (message.method === 'initialize') console.log('not json\\n' + JSON.stringify({ id: message.id, result: {} }));
    else if (message.method === 'refuse') console.log(JSON.stringify({ id: message.id, error: { code: -32600, message: 'refused' } }));
    else if (message.id !== undefined) console.log(JSON.stringify({ method: 'noise' }) + '\\n' + JSON.stringify({ id: message.id, result: { asked: message.method, params: message.params ?? null } }));
  }
});
`;

test('Codex is asked over its own protocol once it has answered initialize, and each request is answered with its result or its error', async () => {
  const asked = await ask(realMachine, server(answering), [{ method: 'one', params: { a: 1 } }, { method: 'refuse' }, { method: 'two' }], { timeoutMilliseconds: 10_000 });
  assert.deepEqual(asked, { ok: true, answers: [{ result: { asked: 'one', params: { a: 1 } } }, { error: 'refused' }, { result: { asked: 'two', params: null } }] });
});

test('a Codex that does not answer in time, exits before it has answered, or cannot be started is answered as a reason', async () => {
  const started = Date.now();
  const silent = await ask(realMachine, server('setTimeout(() => {}, 60_000)'), [{ method: 'one' }], { timeoutMilliseconds: 300 });
  assert.deepEqual(silent, { ok: false, reason: 'it did not answer within 0.3 s' });
  assert.ok(Date.now() - started < 10_000);
  const ended = await ask(realMachine, server('console.error("error: unknown command\\nfor more, see --help"); process.exit(2)'), [{ method: 'one' }], { timeoutMilliseconds: 10_000 });
  assert.deepEqual(ended, { ok: false, reason: 'error: unknown command for more, see --help' });
  const quiet = await ask(realMachine, server('process.exit(3)'), [{ method: 'one' }], { timeoutMilliseconds: 10_000 });
  assert.deepEqual(quiet, { ok: false, reason: 'it exited with code 3 before it answered' });
  const absent = await ask(realMachine, { command: '/nonexistent/codex', args: [] }, [{ method: 'one' }], { timeoutMilliseconds: 10_000 });
  assert.equal(absent.ok, false);
});
