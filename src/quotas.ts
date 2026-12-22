import type { RuntimeQuotaAccount, RuntimeQuotas, RuntimeQuotaWindow } from '../../application';
import type { Answer } from './appserver.ts';
import { type SignIn, planOf } from './signin.ts';

type Translate = (token: string, values?: Record<string, string | number>) => string;
type Fields = Record<string, unknown>;

const openai = 'OpenAI';
// The limit Codex's own work counts against; any other it meters apart, as a
// model's own, is read after it and named as Codex names it.
const main = 'codex';
const fiveHours = 300;
const week = 10_080;
const day = 1_440;

const fields = (value: unknown): Fields | null => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : null);
const finite = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const one = (account: RuntimeQuotaAccount): RuntimeQuotas => ({ accounts: [account] });
const metered = (provider: string, reason: string): RuntimeQuotas => one({ provider, status: 'metered', windows: [], reason });
const unavailable = (reason: string, plan?: string): RuntimeQuotas => one({ provider: openai, ...(plan ? { plan } : {}), status: 'unavailable', windows: [], reason });

// Who serves the models as this sign-in reaches them: the word its quotas
// name the account by. A provider of the person's own has no name here.
export function providerOf(signIn: SignIn): string | undefined {
  if (signIn.state !== 'signed_in') return openai;
  if (signIn.how === 'provider') return undefined;
  return signIn.how === 'bedrock' ? signIn.account : openai;
}

// The quotas a sign-in answers by itself, so that Codex is not started to
// tell them; null where only Codex can tell them.
export function quotasWithoutAsking(signIn: SignIn, t: Translate): RuntimeQuotas | null {
  if (signIn.state === 'signed_out') return { accounts: [] };
  if (signIn.state === 'cannot_tell' || signIn.how === 'chatgpt') return null;
  if (signIn.how === 'provider') return { accounts: [] };
  if (signIn.how === 'bedrock') return metered(signIn.account, t('quotas.metered_cloud', { provider: signIn.account }));
  return metered(openai, t('quotas.metered_key'));
}

function lengthOf(minutes: number | null, t: Translate): string {
  if (minutes === null || minutes <= 0) return t('quotas.window_unnamed');
  if (minutes === fiveHours) return t('quotas.window_five_hour');
  if (minutes === week) return t('quotas.window_week');
  if (minutes % day === 0) return t('quotas.window_days', { count: minutes / day });
  if (minutes % 60 === 0) return t('quotas.window_hours', { count: minutes / 60 });
  return t('quotas.window_minutes', { count: minutes });
}

// Codex tells a reset as seconds since 1970.
function windowOf(id: string, limit: string | null, given: unknown, t: Translate): RuntimeQuotaWindow | null {
  const window = fields(given);
  const usedPercent = finite(window?.usedPercent);
  if (!window || usedPercent === null) return null;
  const length = lengthOf(finite(window.windowDurationMins), t);
  const label = limit === null ? length : t('quotas.window_of', { window: length, limit });
  const resetsAt = finite(window.resetsAt);
  return resetsAt === null ? { id, label, usedPercent } : { id, label, usedPercent, resetsAt: resetsAt * 1000 };
}

function snapshotsOf(read: Fields): [string, Fields][] {
  const byId = fields(read.rateLimitsByLimitId);
  const found = new Map<string, Fields>();
  for (const [key, value] of Object.entries(byId ?? {})) {
    const snapshot = fields(value);
    if (snapshot) found.set(typeof snapshot.limitId === 'string' && snapshot.limitId !== '' ? snapshot.limitId : key, snapshot);
  }
  const single = fields(read.rateLimits);
  if (found.size === 0 && single) found.set(typeof single.limitId === 'string' && single.limitId !== '' ? single.limitId : main, single);
  return [...found.entries()].sort(([a], [b]) => (a === main ? -1 : b === main ? 1 : a < b ? -1 : 1));
}

function extraOf(snapshots: [string, Fields][], t: Translate): string | null {
  for (const [, snapshot] of snapshots) {
    const credits = fields(snapshot.credits);
    if (!credits) continue;
    if (credits.unlimited === true) return t('quotas.credits_unlimited');
    if (credits.hasCredits === true && typeof credits.balance === 'string' && credits.balance.trim() !== '') return t('quotas.credits', { balance: credits.balance.trim() });
  }
  return null;
}

// What Codex answered to `account/rateLimits/read`, which its own /status
// reads. signedInPlan is the plan its sign-in names, used where the limits
// name none.
export function quotasOfAnswer(answer: Answer, signedInPlan: string | undefined, t: Translate): RuntimeQuotas {
  if ('error' in answer) return unavailable(t('quotas.could_not_tell', { reason: answer.error }), signedInPlan);
  const read = fields(answer.result);
  const snapshots = read ? snapshotsOf(read) : [];
  const plan = snapshots.map(([, snapshot]) => planOf(snapshot.planType)).find((told) => told !== undefined) ?? signedInPlan;
  const windows = snapshots.flatMap(([id, snapshot]) => {
    const limit = id === main ? null : typeof snapshot.limitName === 'string' && snapshot.limitName !== '' ? snapshot.limitName : id;
    return [windowOf(`${id}:primary`, limit, snapshot.primary, t), windowOf(`${id}:secondary`, limit, snapshot.secondary, t)];
  }).filter((window): window is RuntimeQuotaWindow => window !== null);
  if (windows.length === 0) return unavailable(t('quotas.no_window'), plan);
  const extra = extraOf(snapshots, t);
  return one({ provider: openai, ...(plan ? { plan } : {}), status: 'read', windows, ...(extra ? { extra } : {}) });
}
