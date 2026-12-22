import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write(`codex-cli ${process.env.FAKE_CODEX_VERSION ?? '0.179.0'}\n`);
  process.exit(0);
}
const home = process.env.HOME;
const said = () => {
  try {
    return JSON.parse(readFileSync(join(home, 'codex-state.json'), 'utf8'));
  } catch {
    return {};
  }
};
const models = [
  { id: 'gpt-6.3-astra', model: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', description: 'Our most capable and intuitive model.', hidden: false, isDefault: true, defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Fast responses with lighter reasoning' }, { reasoningEffort: 'xhigh', description: 'Extra high reasoning depth for complex problems' }, { reasoningEffort: 'persistent', description: 'Keep working on long-running tasks' }] },
  { id: 'gpt-6.2-sol', model: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', description: 'Fast, go-to model for coding and everyday work.', hidden: false, isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Balances speed and reasoning depth for everyday tasks' }] },
  { id: 'gpt-6-astra', model: 'gpt-6-astra', displayName: 'GPT-6-Astra', description: 'Previous generation.', hidden: false, isDefault: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: [] },
  { id: 'gpt-6.2-astra', model: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', description: 'Previous generation model.', hidden: false, isDefault: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: [] },
  { id: 'gpt-5.5', model: 'gpt-5.5', displayName: 'GPT-5.5', description: 'Older.', hidden: false, isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [] },
  { id: 'codex-auto-review', model: 'codex-auto-review', displayName: 'Auto review', description: 'Reviews what the agent asks to do.', hidden: true, isDefault: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: [] },
];
const limits = {
  ordinaryUsageAllowed: true,
  rateLimits: { limitId: 'codex', limitName: null, primary: { usedPercent: 34, windowDurationMins: 300, resetsAt: 1794924600 }, secondary: { usedPercent: 61, windowDurationMins: 10080, resetsAt: 1795251600 }, credits: { hasCredits: true, unlimited: false, balance: '12.50' }, planType: 'plus', rateLimitReachedType: null },
  rateLimitsByLimitId: null,
  rateLimitResetCredits: null,
  accountId: 'account-of-person@example.com',
  rateLimitUpsell: null,
};
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

function answer(message) {
  const state = said();
  appendFileSync(join(home, 'asked-codex.log'), `${message.method} ${JSON.stringify(message.params ?? null)} ${process.cwd()}\n`);
  if (state.broken) {
    process.stdout.write('error: unknown command\n');
    process.exit(2);
  }
  if (message.method === 'initialize') {
    send({ id: message.id, result: { userAgent: 'fake', codexHome: process.env.CODEX_HOME ?? join(home, '.codex'), platformFamily: 'unix', platformOs: 'linux' } });
    send({ method: 'remoteControl/status/changed', params: { status: 'disabled' } });
    return;
  }
  if (message.id === undefined) return;
  if (message.method === 'account/read') send({ id: message.id, result: { account: state.account ?? null, userId: null, requiresOpenaiAuth: state.requiresOpenaiAuth ?? true } });
  else if (message.method === 'model/list') {
    if (state.modelsError) send({ id: message.id, error: { code: -32603, message: state.modelsError } });
    else send({ id: message.id, result: { data: state.models ?? models, nextCursor: null } });
  } else if (message.method === 'account/rateLimits/read') {
    if (state.limitsError) send({ id: message.id, error: { code: -32600, message: state.limitsError } });
    else if (state.account?.type !== 'chatgpt') send({ id: message.id, error: { code: -32600, message: 'codex account authentication required to read rate limits' } });
    else send({ id: message.id, result: state.limits ?? limits });
  } else send({ id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
}

if (args[0] !== 'app-server') {
  appendFileSync(join(home, 'asked-codex.log'), `${args.join(' ')}\n`);
  process.exit(0);
}
process.stderr.write('WARNING: proceeding, even though we could not create PATH aliases\n');
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.trim() !== '') answer(JSON.parse(line));
  }
});
process.stdin.on('end', () => process.exit(0));
