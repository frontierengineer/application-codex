import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Failure, LaunchedAgent, RuntimeImplementation, RuntimeLaunchInput, RuntimeProbe } from '../../application';
import { adapterMinimum, adapterVersion, createCodexRuntime } from '../src/runtime.ts';
import { harness, request } from './harness.ts';

function runtimeOf(h: ReturnType<typeof harness>): RuntimeImplementation {
  return createCodexRuntime(h.context, h.machine);
}

function probeOf(answer: unknown): RuntimeProbe {
  assert.ok(answer && typeof answer === 'object' && 'ready' in answer, `expected a probe, got ${JSON.stringify(answer)}`);
  return answer as RuntimeProbe;
}

function failureOf(answer: unknown): Failure {
  assert.ok(answer && typeof answer === 'object' && 'ok' in answer && answer.ok === false, `expected a failure, got ${JSON.stringify(answer)}`);
  return answer as Failure;
}

const launchInput = (directory: string, extra: Partial<RuntimeLaunchInput> = {}): RuntimeLaunchInput => ({
  directory,
  options: {},
  model: null,
  agentDefinition: '',
  environment: { FROM_WORKER: 'yes' },
  ...extra,
});

const codexOf = (h: ReturnType<typeof harness>): string => join(h.base, 'private', 'agent', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
const adapterOf = (h: ReturnType<typeof harness>): string => join(h.base, 'private', 'agent', 'node_modules', '@agentclientprotocol', 'codex-acp', 'dist', 'index.js');
const saidBy = (h: ReturnType<typeof harness>, state: Record<string, unknown>): void => {
  writeFileSync(join(h.home, 'codex-state.json'), JSON.stringify(state));
};
const askedOf = (h: ReturnType<typeof harness>, method = 'account/read'): number => {
  try {
    return readFileSync(join(h.home, 'asked-codex.log'), 'utf8').split('\n').filter((line) => line.startsWith(`${method} `)).length;
  } catch {
    return 0;
  }
};
const plus = { account: { type: 'chatgpt', email: 'person@example.com', planType: 'plus' }, requiresOpenaiAuth: true };
const launchOf = (h: ReturnType<typeof harness>, index = 0) => JSON.parse(h.spawned[index]?.environment?.FRONTIER_CODEX_LAUNCH ?? '{}') as { command: string; args: string[]; instructions: string | null; directories: string[]; hold: string | null };

test('a worker without Codex reports it missing, and install puts the pinned adapter in the private directory', async () => {
  const h = harness();
  const runtime = runtimeOf(h);
  const missing = probeOf(await runtime.probe());
  assert.equal(missing.ready, false);
  assert.equal(missing.missing, true);
  assert.equal(missing.reason, 'Codex is not installed on this worker yet. It is installed automatically.');
  h.machine.env.FAKE_NPM_LOG = join(h.base, 'npm.json');
  assert.equal(await runtime.install(), undefined);
  const args = JSON.parse(readFileSync(join(h.base, 'npm.json'), 'utf8')) as string[];
  assert.deepEqual(args.slice(0, 3), ['install', '--prefix', join(h.base, 'private', 'agent')]);
  assert.equal(args[args.length - 1], `@agentclientprotocol/codex-acp@${adapterVersion}`);
  const signedOut = probeOf(await runtime.probe());
  assert.equal(signedOut.ready, false);
  assert.equal(signedOut.missing, undefined);
  assert.equal(signedOut.reason, 'Not signed in on this Worker.');
  assert.deepEqual(signedOut.signIn, {
    signedIn: false,
    methods: [
      { id: 'chatgpt', label: 'ChatGPT plan', description: 'Signed in at chatgpt.com, in a browser on this worker', command: h.machine.execPath, args: [codexOf(h), 'login'] },
      { id: 'device', label: 'ChatGPT plan, with a code', description: 'A code entered at chatgpt.com on any device, for a worker with no browser', command: h.machine.execPath, args: [codexOf(h), 'login', '--device-auth'] },
    ],
  });
});

test('a signed-in worker is ready and reports the models Codex lists, grouped by family with their effort levels', async () => {
  const h = harness();
  saidBy(h, plus);
  const runtime = runtimeOf(h);
  assert.equal(await runtime.install(), undefined);
  const probe = probeOf(await runtime.probe());
  assert.equal(probe.ready, true);
  assert.equal(probe.reason, undefined);
  assert.deepEqual(probe.models?.map((model) => [model.label, model.versions.map((version) => version.id)]), [
    ['GPT Astra', ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra']],
    ['GPT Sol', ['gpt-6.2-sol']],
    ['GPT', ['gpt-5.5']],
  ], 'a model Codex hides is not offered');
  assert.deepEqual(probe.models?.map((model) => model.provider), ['OpenAI', 'OpenAI', 'OpenAI'], 'each model names who serves it, as its quotas do');
  const astra = probe.models?.[0]?.versions[0];
  assert.equal(astra?.label, 'GPT-6.3-Astra');
  assert.deepEqual(astra?.settings, [{
    type: 'select',
    key: 'effort',
    label: 'Reasoning effort',
    description: 'How hard Codex reasons before it answers.',
    default: 'low',
    choices: [
      { value: 'low', label: 'Low', description: 'Fast responses with lighter reasoning' },
      { value: 'xhigh', label: 'Extra high', description: 'Extra high reasoning depth for complex problems' },
      { value: 'persistent', label: 'Persistent', description: 'Keep working on long-running tasks' },
    ],
  }]);
  assert.equal(probe.models?.[0]?.versions[2]?.settings, undefined);
  assert.match(readFileSync(join(h.home, 'asked-codex.log'), 'utf8'), new RegExp(`^model/list .* ${join(h.base, 'scratch').replaceAll('.', '\\.')}$`, 'm'), 'Codex is asked from the scratch directory, never a Project');
});

test('an install that cannot reach the registry says so, waits before it is tried again, then is tried again', async () => {
  const h = harness();
  h.machine.env.FAKE_NPM_FAIL = 'network';
  const runtime = runtimeOf(h);
  const failed = failureOf(await runtime.install());
  assert.equal(failed.retriable, true);
  assert.equal(failed.message, "Installing Codex did not finish: this worker can't reach registry.npmjs.org (ENOTFOUND), so npm cannot download Codex; npm reads HTTPS_PROXY and its own `proxy` setting.");
  const waiting = probeOf(await runtime.probe());
  assert.equal(waiting.missing, undefined);
  assert.equal(probeOf(await runtime.probe({ recheck: false })).missing, true, 'a Frontier that times the tries itself is told it is still missing');
  assert.match(waiting.reason ?? '', /did not finish: this worker can't reach registry\.npmjs\.org .*It is tried again in 1 min\.$/);
  h.advance(61_000);
  assert.equal(probeOf(await runtime.probe()).missing, true);
  assert.equal(failureOf(await runtime.install()).retriable, true);
  assert.match(probeOf(await runtime.probe()).reason ?? '', /tried again in 4 min/);
  delete h.machine.env.FAKE_NPM_FAIL;
  h.advance(5 * 60_000);
  assert.equal(await runtime.install(), undefined);
});

test("a registry of the person's own that is unreachable is named, a firewall's certificate is said, and any other failure keeps npm's words", async () => {
  const h = harness();
  const runtime = runtimeOf(h);
  h.machine.env.FAKE_NPM_FAIL = 'mirror';
  assert.match(failureOf(await runtime.install()).message, /^Installing Codex did not finish: this worker can't reach npm\.example\.internal \(ETIMEDOUT\)/);
  h.advance(2 * 60 * 60_000);
  h.machine.env.FAKE_NPM_FAIL = 'certificate';
  assert.equal(failureOf(await runtime.install()).message, 'Installing Codex did not finish: this worker reaches registry.npmjs.org only through a certificate npm does not trust (SELF_SIGNED_CERT_IN_CHAIN), as a firewall that inspects traffic presents; `npm config set cafile <file>` on the worker gives npm that certificate.');
  h.advance(2 * 60 * 60_000);
  h.machine.env.FAKE_NPM_FAIL = 'missing';
  assert.equal(failureOf(await runtime.install()).message, 'Installing Codex did not finish: npm error code E404 npm error 404 Not Found - GET https://registry.npmjs.org/@agentclientprotocol%2fcodex-acp - Not found.');
});

test("the npm beside the worker's Node is used before the PATH's, and the PATH's when there is none beside it", async () => {
  const h = harness();
  const runtime = runtimeOf(h);
  assert.equal(await runtime.install(), undefined);
  const elsewhere = harness();
  rmSync(join(dirname(elsewhere.machine.execPath), 'npm'));
  const fallback = runtimeOf(elsewhere);
  assert.match(failureOf(await fallback.install()).message, /the PATH's npm was run/);
});

test('without npm the install says so', async () => {
  const h = harness();
  h.machine.env.PATH = '/nonexistent';
  const runtime = createCodexRuntime(h.context, { ...h.machine, execPath: join(h.base, 'no-node', 'node') });
  assert.equal(failureOf(await runtime.install()).message, 'Installing Codex did not finish: npm is not on this worker.');
});


test('the sign-in is asked of Codex, kept, and asked again on recheck, once its credential file changes and after ten minutes', async () => {
  const h = harness();
  const runtime = runtimeOf(h);
  await runtime.install();
  const probe = async (recheck = false) => probeOf(await runtime.probe({ recheck }));
  assert.equal((await probe()).signIn?.signedIn, false);
  const first = askedOf(h);
  assert.equal(first, 1);
  saidBy(h, plus);
  assert.equal((await probe()).ready, false, 'the answer is kept');
  assert.equal(askedOf(h), first);
  const signedIn = await probe(true);
  assert.equal(signedIn.ready, true);
  assert.deepEqual([signedIn.signIn?.signedIn, signedIn.signIn?.account], [true, 'ChatGPT Plus']);
  assert.equal(JSON.stringify(signedIn).includes('erson'), false, 'the email address is not reported');
  assert.equal(askedOf(h), first + 1);

  mkdirSync(join(h.home, '.codex'));
  const credential = join(h.home, '.codex', 'auth.json');
  writeFileSync(credential, '');
  saidBy(h, { ...plus, account: { ...plus.account, planType: 'pro' } });
  assert.equal((await probe()).signIn?.account, 'ChatGPT Pro');
  utimesSync(credential, 1, 1);
  await probe();
  assert.equal(askedOf(h), first + 3);
  h.advance(9 * 60_000);
  await probe();
  assert.equal(askedOf(h), first + 3);
  h.advance(61_000);
  saidBy(h, { account: { type: 'apiKey' }, requiresOpenaiAuth: true });
  assert.equal((await probe()).signIn?.account, 'OpenAI API key');
  assert.equal(askedOf(h), first + 4);
  const [one, other] = await Promise.all([probe(true), probe(true)]);
  assert.deepEqual(one, other);
});

test('the credential file is never opened, a cloud provider, a provider of the person\'s own and a key Codex holds are named, and an answer that cannot be read is told as neither', { timeout: 60_000 }, async () => {
  const h = harness();
  const runtime = runtimeOf(h);
  await runtime.install();
  mkdirSync(join(h.home, 'codex-home'));
  h.machine.env.CODEX_HOME = join(h.home, 'codex-home');
  execFileSync('mkfifo', [join(h.home, 'codex-home', 'auth.json')]);
  const signIn = async () => { const { ready, signIn: told, reason } = probeOf(await runtime.probe({ recheck: true })); return [ready, told?.signedIn, told?.account, reason]; };
  assert.deepEqual(await signIn(), [false, false, undefined, 'Not signed in on this Worker.']);
  saidBy(h, { account: { type: 'amazonBedrock', usesCodexManagedCredentials: false }, requiresOpenaiAuth: false });
  assert.deepEqual(await signIn(), [true, true, 'Amazon Bedrock', undefined]);
  saidBy(h, { account: null, requiresOpenaiAuth: false });
  assert.deepEqual(await signIn(), [true, true, 'A model provider of your own', undefined]);
  saidBy(h, { broken: true });
  assert.deepEqual(await signIn(), [true, null, undefined, undefined]);
  h.advance(59_000);
  const asked = askedOf(h, 'initialize');
  await runtime.probe();
  assert.equal(askedOf(h, 'initialize'), asked, 'an answer that could not be read is kept a minute');
  h.advance(2_000);
  await runtime.probe();
  assert.equal(askedOf(h, 'initialize'), asked + 1);
  saidBy(h, { account: { type: 'apiKey' }, requiresOpenaiAuth: true });
  assert.deepEqual(await signIn(), [true, true, 'OpenAI API key', undefined]);
});

test('a Codex the person names with CODEX_PATH is the one asked and signed in with, and an adapter that carries no Codex says so', async () => {
  const h = harness();
  h.machine.env.FAKE_NPM_NO_CODEX = '1';
  const runtime = runtimeOf(h);
  await runtime.install();
  const without = probeOf(await runtime.probe());
  assert.deepEqual([without.ready, without.missing, without.reason], [false, undefined, 'The Codex adapter on this worker carries no Codex, and CODEX_PATH names none.']);
  assert.equal(without.signIn, undefined);
  assert.equal(failureOf(await runtime.launch(launchInput(h.home))).message, 'The Codex adapter on this worker carries no Codex, and CODEX_PATH names none.');
  const own = join(h.fakeBin, 'codex');
  writeFileSync(own, `#!/bin/sh\nexec "${process.execPath}" "${new URL('./fixtures/fake-codex.mjs', import.meta.url).pathname}" "$@"\n`);
  chmodSync(own, 0o755);
  h.machine.env.CODEX_PATH = own;
  saidBy(h, plus);
  const probe = probeOf(await runtime.probe({ recheck: true }));
  assert.equal(probe.ready, true);
  assert.deepEqual(probe.signIn?.methods.map((method) => [method.command, method.args]), [[own, ['login']], [own, ['login', '--device-auth']]]);
});

function adapterOnPath(h: ReturnType<typeof harness>, version: string): string {
  const modules = join(h.base, 'global', 'lib', 'node_modules');
  const own = join(modules, '@agentclientprotocol', 'codex-acp');
  mkdirSync(join(own, 'dist'), { recursive: true });
  writeFileSync(join(own, 'package.json'), JSON.stringify({ version, type: 'module' }));
  writeFileSync(join(own, 'dist', 'index.js'), readFileSync(new URL('./fixtures/fake-adapter.mjs', import.meta.url)));
  chmodSync(join(own, 'dist', 'index.js'), 0o755);
  mkdirSync(join(modules, '@openai', 'codex', 'bin'), { recursive: true });
  writeFileSync(join(modules, '@openai', 'codex', 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.179.0', type: 'module' }));
  writeFileSync(join(modules, '@openai', 'codex', 'bin', 'codex.js'), readFileSync(new URL('./fixtures/fake-codex.mjs', import.meta.url)));
  symlinkSync(join(own, 'dist', 'index.js'), join(h.fakeBin, 'codex-acp'));
  return own;
}

test('an adapter on the PATH at the minimum version or later is used, said in the log, and nothing is installed', async () => {
  const h = harness();
  saidBy(h, plus);
  const [major, minor] = adapterMinimum.split('.').map(Number) as [number, number];
  const newer = `${major}.${minor + 1}.2`;
  const own = adapterOnPath(h, newer);
  const runtime = runtimeOf(h);
  const probe = probeOf(await runtime.probe());
  assert.equal(probe.ready, true);
  assert.equal(probe.missing, undefined);
  await runtime.probe();
  assert.deepEqual(h.logs.filter(({ level }) => level === 'info').map(({ message }) => message), [`Codex runs codex-acp ${newer} from the PATH, at ${join(own, 'dist', 'index.js')}.`]);
  const launched = (await runtime.launch(launchInput(h.home))) as LaunchedAgent;
  const [, created] = await request(launched, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } },
    { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: h.home, mcpServers: [] } },
  ]);
  assert.equal((created?.result as { sessionId: string }).sessionId, 'session-1');
  assert.deepEqual(launchOf(h).args, [join(own, 'dist', 'index.js')]);
  assert.equal(existsSync(join(h.base, 'private', 'agent')), false);
  await launched.stop();
});

test('an adapter on the PATH older than the minimum, or of another major version, is passed over for the pinned one, and the log says which runs and why', async () => {
  const [major] = adapterMinimum.split('.').map(Number) as [number];
  for (const [version, why] of [[`${major}.0.0`, `older than ${adapterMinimum}`], [`${major + 1}.0.0`, `a major version after ${adapterMinimum}`]] as const) {
    const h = harness();
    saidBy(h, plus);
    const own = adapterOnPath(h, version);
    const runtime = runtimeOf(h);
    const missing = probeOf(await runtime.probe());
    assert.equal(missing.missing, true);
    assert.equal(await runtime.install(), undefined);
    assert.equal(probeOf(await runtime.probe()).ready, true);
    await runtime.probe();
    const said = h.logs.filter(({ message }) => message.includes('codex-acp')).map(({ message }) => message);
    assert.equal(said.length, 2, said.join('\n'));
    assert.match(said[0] ?? '', new RegExp(`^The codex-acp on the PATH at ${join(own, 'dist', 'index.js')} is ${version.replaceAll('.', '\\.')}, ${why.replaceAll('.', '\\.')}`));
    assert.match(said[1] ?? '', new RegExp(`^Codex runs codex-acp ${adapterVersion.replaceAll('.', '\\.')}, installed by Frontier\\. The codex-acp on the PATH`));
    const launched = (await runtime.launch(launchInput(h.home))) as LaunchedAgent;
    assert.equal(launchOf(h).args[0], adapterOf(h));
    await launched.stop();
  }
});

test('launch starts the adapter through the launcher, applying the agent definition, model and effort at session start', async () => {
  const h = harness();
  saidBy(h, plus);
  h.machine.env.CODEX_CONFIG = JSON.stringify({ model: 'gpt-5.5', sandbox_workspace_write: { network_access: true } });
  const runtime = runtimeOf(h);
  await runtime.install();
  const directory = join(h.base, 'session');
  mkdirSync(directory);
  const definition = [
    '---',
    'name: Code Reviewer',
    'description: Reviews changes before they merge',
    'tools: Read, Grep, Glob',
    'model: gpt-6.2-sol',
    '---',
    '',
    'You review code. Point out bugs first.',
  ].join('\n');
  const launched = await runtime.launch(launchInput(directory, { agentDefinition: definition, model: { modelId: 'gpt-6.3-astra', settings: { effort: 'high' } } }));
  assert.ok(launched && 'stream' in launched);
  const options = h.spawned[0]!;
  assert.equal(options.command, h.machine.execPath);
  assert.deepEqual(options.args, [join(h.base, 'private', 'bin', 'codex-launch.mjs')]);
  assert.equal(options.cwd, directory);
  assert.equal(options.environment?.FROM_WORKER, 'yes');
  assert.equal(options.environment?.DEFAULT_AUTH_REQUEST, undefined);
  const [initialized, created, other] = await request(launched, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } },
    { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: directory, mcpServers: [], additionalDirectories: ['/elsewhere'], _meta: { worker: { kept: true } } } },
    { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'session-1', prompt: [{ type: 'text', text: 'hi' }] } },
  ]);
  assert.equal((initialized?.result as { protocolVersion: number }).protocolVersion, 1);
  const meta = (created?.result as { _meta: Record<string, unknown> })._meta;
  assert.deepEqual(meta.received, {
    cwd: directory,
    mcpServers: [],
    additionalDirectories: ['/elsewhere'],
    _meta: { worker: { kept: true } },
    systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'You review code. Point out bugs first.' }] },
  });
  assert.deepEqual(JSON.parse(String(meta.config)), { model: 'gpt-6.3-astra', sandbox_workspace_write: { network_access: true }, model_reasoning_effort: 'high' }, "the session's model and effort are set over the worker's own CODEX_CONFIG, which keeps the rest");
  assert.equal(meta.auth, null);
  assert.equal(meta.codexPath, null);
  assert.equal(meta.leaked, null);
  assert.equal(meta.cwd, directory);
  assert.equal(meta.fromWorker, 'yes');
  assert.deepEqual((other?.result as { echo: unknown }).echo, { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'session-1', prompt: [{ type: 'text', text: 'hi' }] } });
  await launched.stop();
});

test("an empty agent definition adds nothing, a definition's own model is used when the session names none, and instructions reach a session that is loaded", async () => {
  const h = harness();
  saidBy(h, plus);
  const runtime = runtimeOf(h);
  await runtime.install();
  const plain = (await runtime.launch(launchInput(h.home))) as LaunchedAgent;
  const [, plainSession] = await request(plain, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } },
    { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: h.home, mcpServers: [] } },
  ]);
  const plainMeta = (plainSession?.result as { _meta: { received: unknown; config: unknown } })._meta;
  assert.deepEqual(plainMeta.received, { cwd: h.home, mcpServers: [] });
  assert.equal(plainMeta.config, null);
  await plain.stop();
  const defined = (await runtime.launch(launchInput(h.home, { agentDefinition: '---\nmodel: gpt-6.2-sol\ndisallowedTools:\n  - Bash\n---\nBe brief.\n' }))) as LaunchedAgent;
  const [, loaded] = await request(defined, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } },
    { jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: 'old', cwd: h.home, mcpServers: [], systemPrompt: { mode: 'append', content: [{ type: 'text', text: "The client's own." }] } } },
  ]);
  const loadedMeta = (loaded?.result as { _meta: { received: { systemPrompt: unknown }; config: string } })._meta;
  assert.deepEqual(loadedMeta.received.systemPrompt, { mode: 'append', content: [{ type: 'text', text: "The client's own." }, { type: 'text', text: 'Be brief.' }] });
  assert.deepEqual(JSON.parse(loadedMeta.config), { model: 'gpt-6.2-sol' });
  await defined.stop();
});

test("a key in the worker's environment is no login: Codex, asked, says it has none, and this Runtime signs nothing in", async () => {
  const h = harness();
  h.machine.env.CODEX_API_KEY = 'sk-test';
  h.machine.env.OPENAI_API_KEY = 'sk-test';
  const runtime = runtimeOf(h);
  await runtime.install();
  const probe = probeOf(await runtime.probe());
  assert.deepEqual([probe.ready, probe.signIn?.signedIn, probe.reason], [false, false, 'Not signed in on this Worker.']);
  assert.match(failureOf(await runtime.launch(launchInput(h.home))).message, /^Not signed in on this Worker\./);
  saidBy(h, { account: { type: 'apiKey' }, requiresOpenaiAuth: true });
  const launched = (await runtime.launch(launchInput(h.home))) as LaunchedAgent;
  assert.equal(h.spawned[0]?.environment?.DEFAULT_AUTH_REQUEST, undefined);
  await launched.stop();
});

test('launch is refused with the reason while Codex is missing or signed out', async () => {
  const h = harness();
  const runtime = runtimeOf(h);
  assert.equal(failureOf(await runtime.launch(launchInput(h.home))).message, 'Codex is not installed on this worker yet. It is installed automatically, then the session starts.');
  await runtime.install();
  const refused = failureOf(await runtime.launch(launchInput(h.home)));
  assert.match(refused.message, /^Not signed in on this Worker\./);
  assert.equal(refused.retriable, true);
  assert.equal(h.spawned.length, 0);
  saidBy(h, plus);
  const launched = (await runtime.launch(launchInput(h.home))) as LaunchedAgent;
  assert.ok('stream' in launched, 'a sign-in made since the last probe is seen at launch');
  await launched.stop();
});
