import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { RuntimeModel, RuntimeSignIn } from '../../application';
import { ask } from './appserver.ts';
import { type Command, type Machine, homeOf } from './machine.ts';
import { type CodexModel, toRuntimeModels } from './models.ts';

type Translate = (token: string, values?: Record<string, string | number>) => string;

// chatgpt: a ChatGPT plan, which has quotas. api_key: a key Codex holds.
// bedrock: Amazon Bedrock. provider: a model provider of the person's own
// that needs no OpenAI login.
export type SignIn =
  | { state: 'signed_in'; how: 'chatgpt' | 'api_key' | 'bedrock' | 'provider'; account: string; plan?: string }
  | { state: 'signed_out' }
  | { state: 'cannot_tell' };

export interface Told {
  signIn: SignIn;
  models: RuntimeModel[];
}

const bedrock = 'Amazon Bedrock';
const plans: Record<string, string> = {
  free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro', prolite: 'Pro Lite', promax: 'Pro Max', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu',
  edu_plus: 'Edu Plus', edu_pro: 'Edu Pro', ent26: 'Enterprise', enterprise_cbp_automation: 'Enterprise', enterprise_cbp_usage_based: 'Enterprise',
  self_serve_business_prolite: 'Business', self_serve_business_usage_based: 'Business',
};

const keptMilliseconds = 10 * 60 * 1000;
const keptUntoldMilliseconds = 60 * 1000;
const answersWithinMilliseconds = 20_000;
const modelsAsked = 200;

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields | null => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : null);

// The plan as a person knows it, or undefined where Codex names none.
export function planOf(planType: unknown): string | undefined {
  if (typeof planType !== 'string' || planType === '' || planType === 'unknown') return undefined;
  const words = planType.split('_').filter(Boolean).join(' ');
  return plans[planType] ?? `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

// Of what Codex answers to `account/read`, only the kind of account and its
// plan are read: the person's email address is beside them. A key in the
// worker's environment is no login: Codex, asked, says it has none.
function fromAccount(answered: unknown, t: Translate): SignIn {
  const read = fields(answered);
  if (!read || typeof read.requiresOpenaiAuth !== 'boolean') return { state: 'cannot_tell' };
  const account = fields(read.account);
  if (account?.type === 'chatgpt') {
    const plan = planOf(account.planType);
    return { state: 'signed_in', how: 'chatgpt', account: plan ? t('signin.account_chatgpt', { plan }) : t('signin.account_chatgpt_no_plan'), ...(plan ? { plan } : {}) };
  }
  if (account?.type === 'apiKey') return { state: 'signed_in', how: 'api_key', account: t('signin.account_key') };
  if (account?.type === 'amazonBedrock') return { state: 'signed_in', how: 'bedrock', account: bedrock };
  if (account) return { state: 'cannot_tell' };
  return read.requiresOpenaiAuth ? { state: 'signed_out' } : { state: 'signed_in', how: 'provider', account: t('signin.account_provider') };
}

function fromModels(answered: unknown, t: Translate): RuntimeModel[] {
  const data = fields(answered)?.data;
  return Array.isArray(data) ? toRuntimeModels(data.map(fields).filter((model): model is Fields => model !== null) as unknown as CodexModel[], t) : [];
}

async function modifiedAt(path: string): Promise<number> {
  return (await stat(path).catch(() => null))?.mtimeMs ?? 0;
}

export class SignIns {
  private kept: { told: Told; until: number; key: string } | null = null;
  private asking: Promise<Told> | null = null;
  private readonly machine: Machine;
  private readonly scratch: string;
  private readonly t: Translate;
  constructor(machine: Machine, scratch: string, t: Translate) {
    this.machine = machine;
    this.scratch = scratch;
    this.t = t;
  }

  // Asked of Codex itself, with the models it offers, and kept, for each
  // asking starts a process and a Worker probes every few seconds. Its
  // auth.json is only stat'd, so that a login made in a terminal of the
  // person's own shows at once.
  async told(cli: Command, recheck = false): Promise<Told> {
    const stamp = await modifiedAt(join(this.machine.env.CODEX_HOME || join(homeOf(this.machine), '.codex'), 'auth.json'));
    const key = [cli.command, ...cli.args, stamp].join(' ');
    if (!recheck && this.kept && this.kept.key === key && this.machine.now() < this.kept.until) return this.kept.told;
    if (this.asking) return this.asking;
    const asking = this.ask(cli, key);
    this.asking = asking;
    try {
      return await asking;
    } finally {
      if (this.asking === asking) this.asking = null;
    }
  }

  private async ask(cli: Command, key: string): Promise<Told> {
    const asked = await ask(this.machine, cli, [{ method: 'account/read', params: { refreshToken: false } }, { method: 'model/list', params: { limit: modelsAsked } }], { cwd: this.scratch, timeoutMilliseconds: answersWithinMilliseconds });
    const [account, models] = asked.ok ? asked.answers : [];
    const signIn: SignIn = account && 'result' in account ? fromAccount(account.result, this.t) : { state: 'cannot_tell' };
    const told: Told = { signIn, models: models && 'result' in models ? fromModels(models.result, this.t) : [] };
    this.kept = { told, until: this.machine.now() + (signIn.state === 'cannot_tell' ? keptUntoldMilliseconds : keptMilliseconds), key };
    return told;
  }
}

export function runtimeSignIn(signIn: SignIn, cli: Command, t: Translate): RuntimeSignIn {
  const way = (id: string, flags: string[]) => ({ id, label: t(`signin.${id}`), description: t(`signin.${id}_description`), command: cli.command, args: [...cli.args, 'login', ...flags] });
  return {
    signedIn: signIn.state === 'signed_in' ? true : signIn.state === 'signed_out' ? false : null,
    ...(signIn.state === 'signed_in' ? { account: signIn.account } : {}),
    methods: [way('chatgpt', []), way('device', ['--device-auth'])],
  };
}
