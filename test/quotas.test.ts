import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RuntimeImplementation, RuntimeQuotas } from '../../application';
import { createCodexRuntime } from '../src/runtime.ts';
import { providerOf, quotasOfAnswer, quotasWithoutAsking } from '../src/quotas.ts';
import type { SignIn } from '../src/signin.ts';
import { harness } from './harness.ts';

const here = dirname(fileURLToPath(import.meta.url));
const english = (JSON.parse(readFileSync(join(here, '..', 'translations.json'), 'utf8')) as Record<string, Record<string, string>>).en ?? {};
const t = (token: string, values: Record<string, string | number> = {}): string => (english[token] ?? token).replace(/\{(\w+)\}/g, (whole, key: string) => (key in values ? String(values[key]) : whole));
const fiveHours = 1794924600;
const week = 1795251600;
const snapshot = (rest: Record<string, unknown> = {}) => ({ limitId: 'codex', limitName: null, primary: { usedPercent: 34, windowDurationMins: 300, resetsAt: fiveHours }, secondary: { usedPercent: 61, windowDurationMins: 10080, resetsAt: week }, credits: null, planType: 'plus', rateLimitReachedType: null, ...rest });
const read = (result: unknown, plan?: string): RuntimeQuotas => quotasOfAnswer({ result }, plan, t);

test('a ChatGPT plan is read with its plan and the share and reset of its 5-hour session and its week', () => {
  assert.deepEqual(read({ rateLimits: snapshot(), rateLimitsByLimitId: null }), { accounts: [{
    provider: 'OpenAI', plan: 'Plus', status: 'read', windows: [
      { id: 'codex:primary', label: '5-hour session', usedPercent: 34, resetsAt: Date.parse('2026-11-17T14:10:00.000Z') },
      { id: 'codex:secondary', label: 'Week', usedPercent: 61, resetsAt: Date.parse('2026-11-21T09:00:00.000Z') },
    ],
  }] });
});

test('each limit Codex meters apart is read after its own, named as Codex names it; a window of another length is named by its length, one with no share is left out, and credits are said', () => {
  const answered = read({
    rateLimits: snapshot(),
    rateLimitsByLimitId: {
      spark: { limitId: 'spark', limitName: 'GPT-6-Luna', primary: { usedPercent: 12.5, windowDurationMins: 1440, resetsAt: null }, secondary: null, credits: null, planType: null },
      codex: snapshot({ planType: 'prolite', secondary: { usedPercent: 101, windowDurationMins: 90, resetsAt: week }, credits: { hasCredits: true, unlimited: false, balance: '12.50' } }),
      other: { limitId: null, limitName: null, primary: { usedPercent: 'most', windowDurationMins: 300, resetsAt: fiveHours }, secondary: { usedPercent: 5, windowDurationMins: null, resetsAt: 'soon' }, credits: null, planType: null },
    },
  });
  assert.deepEqual(answered, { accounts: [{
    provider: 'OpenAI', plan: 'Pro Lite', status: 'read', extra: 'Credits left: 12.50', windows: [
      { id: 'codex:primary', label: '5-hour session', usedPercent: 34, resetsAt: fiveHours * 1000 },
      { id: 'codex:secondary', label: '90-minute window', usedPercent: 101, resetsAt: week * 1000 },
      { id: 'other:secondary', label: 'Limit, other', usedPercent: 5 },
      { id: 'spark:primary', label: '1-day window, GPT-6-Luna', usedPercent: 12.5 },
    ],
  }] });
  assert.equal(read({ rateLimits: snapshot({ credits: { hasCredits: true, unlimited: true, balance: null } }) }).accounts[0]?.extra, 'Unlimited credits');
  assert.equal(read({ rateLimits: snapshot({ credits: { hasCredits: false, unlimited: false, balance: null } }) }).accounts[0]?.extra, undefined);
});

test('the plan the sign-in names is used where the limits name none, a plan Frontier does not know is shown as written, and limits with no window are unavailable', () => {
  assert.equal(read({ rateLimits: snapshot({ planType: null }) }, 'Team').accounts[0]?.plan, 'Team');
  assert.equal(read({ rateLimits: snapshot({ planType: 'unknown' }) }).accounts[0]?.plan, undefined);
  assert.equal(read({ rateLimits: snapshot({ planType: 'edu_research' }) }).accounts[0]?.plan, 'Edu research');
  assert.deepEqual(read({ rateLimits: snapshot({ primary: null, secondary: null }) }), { accounts: [{ provider: 'OpenAI', plan: 'Plus', status: 'unavailable', windows: [], reason: 'Codex reported no limit this Runtime reads' }] });
  assert.deepEqual(read({ nothing: true }, 'Pro'), { accounts: [{ provider: 'OpenAI', plan: 'Pro', status: 'unavailable', windows: [], reason: 'Codex reported no limit this Runtime reads' }] });
});

test("what Codex says when it cannot read its limits is that account's reason, never a failure", () => {
  assert.deepEqual(quotasOfAnswer({ error: 'failed to fetch codex rate limits: 503' }, 'Plus', t), { accounts: [{ provider: 'OpenAI', plan: 'Plus', status: 'unavailable', windows: [], reason: 'Codex could not tell its quotas: failed to fetch codex rate limits: 503' }] });
});

test('a sign-in that tells its quotas by itself is answered without asking Codex', () => {
  assert.deepEqual(quotasWithoutAsking({ state: 'signed_out' }, t), { accounts: [] });
  assert.deepEqual([
    { state: 'signed_in', how: 'chatgpt', account: 'ChatGPT Plus' }, { state: 'signed_in', how: 'api_key', account: 'OpenAI API key' }, { state: 'signed_out' }, { state: 'cannot_tell' },
    { state: 'signed_in', how: 'bedrock', account: 'Amazon Bedrock' }, { state: 'signed_in', how: 'provider', account: 'A model provider of your own' },
  ].map((signIn) => providerOf(signIn as SignIn)), ['OpenAI', 'OpenAI', 'OpenAI', 'OpenAI', 'Amazon Bedrock', undefined], 'the models name the provider the quotas name, and none where it is the person\'s own');
  assert.deepEqual(quotasWithoutAsking({ state: 'signed_in', how: 'provider', account: 'A model provider of your own' }, t), { accounts: [] });
  assert.deepEqual(quotasWithoutAsking({ state: 'signed_in', how: 'api_key', account: 'OpenAI API key' }, t), { accounts: [{ provider: 'OpenAI', status: 'metered', windows: [], reason: 'Billed per token through the OpenAI API; no quota' }] });
  assert.deepEqual(quotasWithoutAsking({ state: 'signed_in', how: 'bedrock', account: 'Amazon Bedrock' }, t), { accounts: [{ provider: 'Amazon Bedrock', status: 'metered', windows: [], reason: 'Billed by Amazon Bedrock; no quota' }] });
  assert.equal(quotasWithoutAsking({ state: 'signed_in', how: 'chatgpt', account: 'ChatGPT Plus', plan: 'Plus' }, t), null);
  assert.equal(quotasWithoutAsking({ state: 'cannot_tell' }, t), null);
});

const quotasOf = async (runtime: RuntimeImplementation): Promise<RuntimeQuotas> => {
  const answer = await runtime.quotas?.();
  assert.ok(answer && 'accounts' in answer, `expected quotas, got ${JSON.stringify(answer)}`);
  return answer;
};
const saidBy = (h: ReturnType<typeof harness>, state: Record<string, unknown>): void => writeFileSync(join(h.home, 'codex-state.json'), JSON.stringify(state));
const asked = (h: ReturnType<typeof harness>): string[] => {
  try {
    return readFileSync(join(h.home, 'asked-codex.log'), 'utf8').split('\n').filter((line) => line.startsWith('account/rateLimits/read '));
  } catch {
    return [];
  }
};
const plus = { account: { type: 'chatgpt', email: 'person@example.com', planType: 'plus' }, requiresOpenaiAuth: true };

test('the Runtime asks the Codex it installed for the quotas of the plan it is signed in to, from the scratch directory, and tells no more than the plan and its windows', async () => {
  const h = harness();
  saidBy(h, plus);
  const runtime = createCodexRuntime(h.context, h.machine);
  assert.equal(await runtime.install(), undefined);
  const told = await quotasOf(runtime);
  assert.deepEqual(told, { accounts: [{
    provider: 'OpenAI', plan: 'Plus', status: 'read', extra: 'Credits left: 12.50', windows: [
      { id: 'codex:primary', label: '5-hour session', usedPercent: 34, resetsAt: fiveHours * 1000 },
      { id: 'codex:secondary', label: 'Week', usedPercent: 61, resetsAt: week * 1000 },
    ],
  }] });
  assert.equal(JSON.stringify(told).includes('erson'), false, 'neither the email address nor the account id is told');
  assert.deepEqual(asked(h), [`account/rateLimits/read null ${join(h.base, 'scratch')}`]);
});

test('signed out there is no account, a key is billed per token without asking for limits, and before Codex is installed the quotas are unavailable', async () => {
  const h = harness();
  const runtime = createCodexRuntime(h.context, h.machine);
  assert.deepEqual(await runtime.quotas?.(), { ok: false, unavailable: true, message: 'Codex is not installed on this worker yet.' });
  assert.equal(await runtime.install(), undefined);
  assert.deepEqual(await quotasOf(runtime), { accounts: [] });
  saidBy(h, { account: { type: 'apiKey' }, requiresOpenaiAuth: true });
  h.advance(11 * 60_000);
  assert.deepEqual(await quotasOf(runtime), { accounts: [{ provider: 'OpenAI', status: 'metered', windows: [], reason: 'Billed per token through the OpenAI API; no quota' }] });
  assert.deepEqual(asked(h), []);
});

test("limits Codex could not fetch are the account's reason in Codex's own words", async () => {
  const h = harness();
  saidBy(h, { ...plus, limitsError: 'failed to fetch codex rate limits: token expired, sign in again' });
  const runtime = createCodexRuntime(h.context, h.machine);
  assert.equal(await runtime.install(), undefined);
  assert.deepEqual(await quotasOf(runtime), { accounts: [{ provider: 'OpenAI', plan: 'Plus', status: 'unavailable', windows: [], reason: 'Codex could not tell its quotas: failed to fetch codex rate limits: token expired, sign in again' }] });
});
