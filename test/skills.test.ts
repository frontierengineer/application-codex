import { type TestContext, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { LaunchedAgent, RuntimeImplementation, RuntimeLaunchInput, RuntimeSkill } from '../../application';
import { createCodexRuntime } from '../src/runtime.ts';
import { harness, request } from './harness.ts';

type Harness = ReturnType<typeof harness>;

async function signedIn(): Promise<{ h: Harness; runtime: RuntimeImplementation }> {
  const h = harness();
  writeFileSync(join(h.home, 'codex-state.json'), JSON.stringify({ account: { type: 'chatgpt', email: null, planType: 'plus' }, requiresOpenaiAuth: true }));
  const runtime = createCodexRuntime(h.context, h.machine);
  assert.equal(await runtime.install(), undefined);
  return { h, runtime };
}

const launchInput = (h: Harness, skills?: RuntimeSkill[]): RuntimeLaunchInput => ({
  directory: h.home,
  options: {},
  model: null,
  agentDefinition: '',
  environment: {},
  ...(skills === undefined ? {} : { skills }),
});

function skillFolder(h: Harness, folder: string, name: string, files: Record<string, string> = {}): RuntimeSkill {
  const directory = join(h.base, 'skill-folders', folder);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'SKILL.md'), `---\nname: ${JSON.stringify(name)}\ndescription: "What ${name} is for"\n---\nUse ${name}.\n`);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), content);
  }
  return { name, description: `What ${name} is for`, directory };
}

function tree(directory: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[relative(directory, path)] = readFileSync(path, 'utf8');
  }
  return files;
}

function stoppedAfter(t: TestContext): LaunchedAgent[] {
  const agents: LaunchedAgent[] = [];
  t.after(async () => {
    for (const agent of agents) await agent.stop();
  });
  return agents;
}

async function launched(h: Harness, runtime: RuntimeImplementation, agents: LaunchedAgent[], skills?: RuntimeSkill[]): Promise<{ agent: LaunchedAgent; options: string[] | null }> {
  const agent = (await runtime.launch(launchInput(h, skills))) as LaunchedAgent;
  assert.ok(agent && 'stream' in agent, `expected an agent, got ${JSON.stringify(agent)}`);
  agents.push(agent);
  const [, created] = await request(agent, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } },
    { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: h.home, mcpServers: [] } },
  ]);
  const received = (created?.result as { _meta: { received: { additionalDirectories?: string[] } } })._meta.received;
  return { agent, options: received.additionalDirectories ?? null };
}

function folderOf(directories: string[] | null): string {
  assert.equal(directories?.length, 1, `expected one folder of Skills, got ${JSON.stringify(directories)}`);
  return directories[0]!;
}

function deadPid(): number {
  const ended = spawnSync(process.execPath, ['-e', '']);
  assert.ok(ended.pid);
  return ended.pid;
}

test("a launch with Skills hands Codex one more directory holding a copy of each Skill's folder, which no launch after it changes", async (t) => {
  const { h, runtime } = await signedIn();
  const agents = stoppedAfter(t);
  const pdf = skillFolder(h, 'pdf-1', 'pdf', { 'scripts/extract.sh': '#!/bin/sh\npdftotext "$1"\n', 'reference.md': 'Fonts.' });
  chmodSync(join(pdf.directory, 'scripts', 'extract.sh'), 0o755);
  const review = skillFolder(h, 'review-1', 'review');
  const pdfAsHanded = tree(pdf.directory);

  const first = await launched(h, runtime, agents, [pdf, review]);
  const folder = folderOf(first.options);
  assert.equal(dirname(folder), join(h.base, 'private', 'skills'));
  assert.deepEqual(readdirSync(folder), ['.agents']);
  assert.deepEqual(readdirSync(join(folder, '.agents', 'skills')).sort(), ['pdf', 'review']);
  assert.deepEqual(tree(join(folder, '.agents', 'skills', 'pdf')), pdfAsHanded);
  assert.deepEqual(tree(join(folder, '.agents', 'skills', 'review')), tree(review.directory));
  assert.ok(statSync(join(folder, '.agents', 'skills', 'pdf', 'scripts', 'extract.sh')).mode & 0o100, 'a program the Skill runs stays one');
  assert.deepEqual(tree(pdf.directory), pdfAsHanded, "the Skill's own folder is left as it was");
  const launch = JSON.parse(h.spawned[0]?.environment?.FRONTIER_CODEX_LAUNCH ?? '{}') as { hold: string | null };
  assert.equal(launch.hold, `${folder}.held`);
  assert.equal(readdirSync(`${folder}.held`).length, 1, 'the launcher holds the folder while it runs');

  const again = await launched(h, runtime, agents, [review, pdf]);
  assert.equal(folderOf(again.options), folder, 'the same Skills are the same folder');

  writeFileSync(join(pdf.directory, 'reference.md'), 'Fonts and forms.');
  const edited = await launched(h, runtime, agents, [pdf, review]);
  const editedFolder = folderOf(edited.options);
  assert.notEqual(editedFolder, folder);
  assert.equal(readFileSync(join(editedFolder, '.agents', 'skills', 'pdf', 'reference.md'), 'utf8'), 'Fonts and forms.');
  assert.deepEqual(tree(join(folder, '.agents', 'skills', 'pdf')), pdfAsHanded, 'what a running agent was handed is unchanged');

  const fewer = await launched(h, runtime, agents, [review]);
  const fewerFolder = folderOf(fewer.options);
  assert.deepEqual(readdirSync(join(fewerFolder, '.agents', 'skills')), ['review']);
  assert.deepEqual(readdirSync(join(folder, '.agents', 'skills')).sort(), ['pdf', 'review']);

});

test('a launch without Skills hands Codex no directory', async (t) => {
  const { h, runtime } = await signedIn();
  const agents = stoppedAfter(t);
  for (const skills of [undefined, []]) {
    const { options } = await launched(h, runtime, agents, skills);
    assert.equal(options, null);
  }
  assert.equal(existsSync(join(h.base, 'private', 'skills')), false);
  for (const options of h.spawned.map((spawned) => JSON.parse(spawned.environment?.FRONTIER_CODEX_LAUNCH ?? '{}') as { hold: unknown })) assert.equal(options.hold, null);
});

test('a Skill Codex cannot load is left out, the log says why, and the session starts with the rest', async (t) => {
  const { h, runtime } = await signedIn();
  const agents = stoppedAfter(t);
  const pdf = skillFolder(h, 'pdf-1', 'pdf');
  const twin = skillFolder(h, 'pdf-2', 'pdf');
  const shouting = skillFolder(h, 'pdf-3', 'PDF');
  const unnamed = { ...skillFolder(h, 'escape-1', 'escape'), name: '../escape' };
  const renamed = { ...skillFolder(h, 'dotted-1', 'dotted'), name: 'dotted.v2' };
  const empty: RuntimeSkill = { name: 'empty', description: 'Nothing', directory: join(h.base, 'skill-folders', 'empty-1') };
  mkdirSync(empty.directory);
  const gone: RuntimeSkill = { name: 'gone', description: 'Gone', directory: join(h.base, 'skill-folders', 'gone-1') };

  const { options } = await launched(h, runtime, agents, [pdf, twin, shouting, unnamed, renamed, empty, gone]);
  const folder = folderOf(options);
  assert.deepEqual(readdirSync(join(folder, '.agents', 'skills')), ['pdf']);
  assert.deepEqual(tree(join(folder, '.agents', 'skills', 'pdf')), tree(pdf.directory));
  const said = h.logs.filter(({ level, message }) => level === 'warn' && message === 'Codex was not handed a Skill it cannot load');
  assert.equal(said.length, 6);

  const none = await launched(h, runtime, agents, [empty, gone]);
  assert.equal(none.options, null);
});

test('a Skills folder that cannot be written starts the session without Skills, and the log says why', async (t) => {
  const { h, runtime } = await signedIn();
  const agents = stoppedAfter(t);
  writeFileSync(join(h.base, 'private', 'skills'), 'not a folder');
  const { options } = await launched(h, runtime, agents, [skillFolder(h, 'pdf-1', 'pdf')]);
  assert.equal(options, null);
  assert.deepEqual(h.logs.filter(({ level }) => level === 'warn').map(({ message }) => message), ['Codex was handed no Skills, as their folder could not be written']);
});

test('a Skills folder no running agent holds is removed at the next launch, and one a running agent holds is kept', async (t) => {
  const { h, runtime } = await signedIn();
  const agents = stoppedAfter(t);
  const pdf = skillFolder(h, 'pdf-1', 'pdf');
  const review = skillFolder(h, 'review-1', 'review');
  const root = join(h.base, 'private', 'skills');

  const holding = await launched(h, runtime, agents, [pdf]);
  const held = folderOf(holding.options);
  const other = await launched(h, runtime, agents, [review]);
  const kept = folderOf(other.options);
  const partial = join(root, '.0123456789abcdef-00000000.partial');
  mkdirSync(partial);
  utimesSync(partial, h.machine.now() / 1000, h.machine.now() / 1000);

  h.advance(11 * 60_000);
  const later = await launched(h, runtime, agents, [review]);
  assert.equal(folderOf(later.options), kept);
  assert.ok(existsSync(join(held, '.agents', 'skills', 'pdf', 'SKILL.md')), 'a folder a running agent holds stays');
  assert.equal(existsSync(partial), false, 'a folder left half written is removed');

  await holding.agent.stop();
  assert.deepEqual(readdirSync(`${held}.held`), [], 'the launcher lets go of the folder as it exits');
  writeFileSync(join(`${held}.held`, String(deadPid())), '');
  h.advance(11 * 60_000);
  const last = await launched(h, runtime, agents, [review]);
  assert.equal(folderOf(last.options), kept);
  assert.equal(existsSync(held), false, 'a folder only an ended launcher held is removed');
  assert.equal(existsSync(`${held}.held`), false);
  assert.equal(existsSync(`${held}.used`), false);
  assert.ok(existsSync(join(kept, '.agents', 'skills', 'review', 'SKILL.md')));

});

test('launches at once, one handing a folder the other would remove, each start with their folder in place', async (t) => {
  const { h, runtime } = await signedIn();
  const agents = stoppedAfter(t);
  const pdf = skillFolder(h, 'pdf-1', 'pdf');
  const review = skillFolder(h, 'review-1', 'review');
  const first = await launched(h, runtime, agents, [pdf]);
  const stale = folderOf(first.options);
  await first.agent.stop();
  h.advance(11 * 60_000);
  const [reviewing, reading] = await Promise.all([launched(h, runtime, agents, [review]), launched(h, runtime, agents, [pdf])]);
  assert.equal(folderOf(reading.options), stale);
  assert.ok(existsSync(join(stale, '.agents', 'skills', 'pdf', 'SKILL.md')));
  assert.ok(existsSync(join(folderOf(reviewing.options), '.agents', 'skills', 'review', 'SKILL.md')));
});
