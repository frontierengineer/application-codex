import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type {
  Failure,
  LaunchedAgent,
  RuntimeContext,
  RuntimeImplementation,
  RuntimeLaunchInput,
  RuntimeProbe,
  RuntimeQuotas,
  Unavailable,
} from '../../application';
import { ask } from './appserver.ts';
import { isEmptyDefinition, parseAgentDefinition } from './definition.ts';
import { type InstallOutcome, Installer, npmInstall } from './installer.ts';
import { type Command, type Machine, nodeAware, realMachine, which } from './machine.ts';
import { providerOf, quotasOfAnswer, quotasWithoutAsking } from './quotas.ts';
import { launcherScript } from './scripts.ts';
import { type SignIn, SignIns, runtimeSignIn } from './signin.ts';
import { SkillsFolders } from './skills.ts';
import { failure, text } from './text.ts';
import { judgeVersion } from './version.ts';

// The adapter drives `codex app-server`, and carries the Codex it was
// released with as its `@openai/codex` dependency.
export const adapterPackage = '@agentclientprotocol/codex-acp';
export const adapterVersion = '2.17.0';
// An adapter on the PATH older than this, or of another major version, is
// passed over for the one installed at adapterVersion.
export const adapterMinimum = '2.17.0';

const quotasWithinMilliseconds = 30_000;

interface Adapter {
  command: Command;
  entry: string;
  version: string | null;
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function writeIfChanged(path: string, content: string): Promise<void> {
  const existing = await readFile(path, 'utf8').catch(() => null);
  if (existing !== content) await writeFile(path, content);
}

export function createCodexRuntime(context: RuntimeContext, machine: Machine = realMachine): RuntimeImplementation {
  const t = (token: string, values: Record<string, string | number> = {}) => text(context, token, values);
  const prefix = join(context.directories.private, 'agent');
  const bin = join(context.directories.private, 'bin');
  const launcherPath = join(bin, 'codex-launch.mjs');
  const skillsFolders = new SkillsFolders(join(context.directories.private, 'skills'), (message, fields) => void context.logger.warn(message, fields));
  const installer = new Installer(machine);
  const signIns = new SignIns(machine, context.directories.scratch, t);

  async function writeScripts(): Promise<void> {
    await mkdir(bin, { recursive: true });
    await writeIfChanged(launcherPath, launcherScript);
  }

  async function privateAdapter(): Promise<Adapter | null> {
    const manifest = join(prefix, 'node_modules', ...adapterPackage.split('/'), 'package.json');
    const pkg = await readJson(manifest);
    if (!pkg) return null;
    const bins = pkg.bin;
    const relative = typeof bins === 'string' ? bins : bins && typeof bins === 'object' ? (bins as Record<string, string>)['codex-acp'] : undefined;
    const entry = join(dirname(manifest), relative ?? 'dist/index.js');
    if (!existsSync(entry)) return null;
    return { command: { command: machine.execPath, args: [entry] }, entry, version: typeof pkg.version === 'string' ? pkg.version : null };
  }

  async function pathAdapter(): Promise<Adapter | null> {
    const found = await which(machine, 'codex-acp');
    if (!found) return null;
    const command = await nodeAware(machine, found);
    if (!command) return null;
    const entry = command.args[0] ?? command.command;
    const pkg = await readJson(join(dirname(dirname(entry)), 'package.json'));
    return { command, entry, version: pkg && typeof pkg.version === 'string' ? pkg.version : null };
  }

  let said = '';
  function say(key: string, message: string, fields: Record<string, string>): void {
    if (key === said) return;
    said = key;
    void context.logger.info(message, fields);
  }

  async function locateAdapter(): Promise<Adapter | null> {
    const fromPath = await pathAdapter();
    let passedOver = '';
    if (fromPath) {
      const verdict = judgeVersion(fromPath.version, adapterMinimum);
      if (verdict.usable) {
        say(`path ${fromPath.entry} ${fromPath.version}`, t('log.adapter_path', { version: fromPath.version ?? '', path: fromPath.entry }), { path: fromPath.entry, version: fromPath.version ?? '' });
        return fromPath;
      }
      const values = { version: fromPath.version ?? '', path: fromPath.entry, minimum: adapterMinimum };
      passedOver = verdict.why === 'older' ? t('log.adapter_passed_over_older', values)
        : verdict.why === 'newer_major' ? t('log.adapter_passed_over_newer_major', values)
          : t('log.adapter_passed_over_unknown', values);
    }
    const installed = await privateAdapter();
    const usable = installed && installed.version === adapterVersion ? installed : null;
    if (usable) say(`private ${usable.entry} ${passedOver}`, [t('log.adapter_private', { version: adapterVersion }), passedOver].filter(Boolean).join(' '), { path: usable.entry, version: adapterVersion });
    else if (passedOver) say(`none ${passedOver}`, passedOver, { path: fromPath?.entry ?? '' });
    return usable;
  }

  // The Codex the adapter runs: the one CODEX_PATH names in the worker's
  // environment, which the adapter reads too, else the one the adapter
  // carries, found as the adapter finds it.
  async function cliOf(adapter: Adapter): Promise<Command | null> {
    const named = machine.env.CODEX_PATH;
    if (named) return nodeAware(machine, named);
    if (!/\.(c|m)?js$/.test(adapter.entry)) return null;
    try {
      return { command: machine.execPath, args: [createRequire(adapter.entry).resolve('@openai/codex/bin/codex.js')] };
    } catch {
      return null;
    }
  }

  const notSignedIn = (signIn: SignIn): string | null => (signIn.state === 'signed_out' ? t('probe.signed_out') : null);

  // A Frontier that asks with an input times the tries of a failed install
  // itself; one that asks with none tries at every probe that says missing.
  async function probe(input?: { recheck: boolean }): Promise<RuntimeProbe | Failure | Unavailable> {
    try {
      if (installer.busy) return { ready: false, reason: t('probe.installing') };
      const adapter = await locateAdapter();
      if (!adapter) {
        const failed = input ? null : installer.failure();
        if (failed) {
          const minutes = Math.max(1, Math.ceil((failed.retryAt - machine.now()) / 60_000));
          return { ready: false, reason: t('probe.install_failed', { reason: failed.message, minutes }) };
        }
        return { ready: false, missing: true, reason: t('probe.missing') };
      }
      const cli = await cliOf(adapter);
      if (!cli) return { ready: false, reason: t('probe.no_codex') };
      const { signIn, models } = await signIns.told(cli, input?.recheck);
      const reason = notSignedIn(signIn);
      const answer: RuntimeProbe = { ready: reason === null, signIn: runtimeSignIn(signIn, cli, t) };
      if (reason !== null) answer.reason = reason;
      const provider = providerOf(signIn);
      if (models.length > 0) answer.models = provider === undefined ? models : models.map((model) => ({ ...model, provider }));
      return answer;
    } catch (error) {
      return failure(t('probe.could_not_run', { reason: error instanceof Error ? error.message : String(error) }), true);
    }
  }

  // Asked of Codex itself, which reads its own sign-in and asks OpenAI as its
  // own /status does; no token passes through this Runtime.
  async function quotas(): Promise<RuntimeQuotas | Failure | Unavailable> {
    try {
      if (installer.busy) return { ok: false, unavailable: true, message: t('probe.installing') };
      const adapter = await locateAdapter();
      if (!adapter) return { ok: false, unavailable: true, message: t('quotas.missing') };
      const cli = await cliOf(adapter);
      if (!cli) return { ok: false, unavailable: true, message: t('probe.no_codex') };
      const { signIn } = await signIns.told(cli);
      const answered = quotasWithoutAsking(signIn, t);
      if (answered) return answered;
      const plan = signIn.state === 'signed_in' ? signIn.plan : undefined;
      const asked = await ask(machine, cli, [{ method: 'account/rateLimits/read' }], { cwd: context.directories.scratch, timeoutMilliseconds: quotasWithinMilliseconds });
      return quotasOfAnswer(asked.ok ? asked.answers[0]! : { error: asked.reason }, plan, t);
    } catch (error) {
      return failure(t('quotas.could_not_run', { reason: error instanceof Error ? error.message : String(error) }), true);
    }
  }

  function installReason(outcome: Extract<InstallOutcome, { ok: false }>): string {
    if (!outcome.unreached) return outcome.reason;
    const { host, code, certificate } = outcome.unreached;
    return t(certificate ? 'install.untrusted_certificate' : 'install.unreachable', { host, code });
  }

  async function install(): Promise<void | Failure | Unavailable> {
    const outcome = await installer.run(async () => {
      await mkdir(prefix, { recursive: true });
      const installed = await npmInstall(machine, prefix, `${adapterPackage}@${adapterVersion}`);
      if (!installed.ok) return { ok: false, reason: installReason(installed) };
      const adapter = await privateAdapter();
      if (!adapter || adapter.version !== adapterVersion) return { ok: false, reason: t('install.not_found_after') };
      return { ok: true };
    });
    if (!outcome.ok) return failure(t('install.failed', { reason: outcome.reason }), true);
    void context.logger.info('Installed Codex', { package: `${adapterPackage}@${adapterVersion}` });
    await writeScripts();
  }

  // The session's model and effort, set over the CODEX_CONFIG the worker's
  // environment already holds, which keeps its other members.
  function configOf(input: RuntimeLaunchInput, model: string | null, effort: string | null): string | null {
    if (model === null && effort === null) return null;
    let config: Record<string, unknown> = {};
    const existing = input.environment.CODEX_CONFIG ?? machine.env.CODEX_CONFIG;
    if (existing) {
      try {
        const parsed: unknown = JSON.parse(existing);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) config = { ...(parsed as Record<string, unknown>) };
        else throw new Error('not an object');
      } catch {
        void context.logger.warn('CODEX_CONFIG on this worker is not a JSON object, so it was replaced for this session');
      }
    }
    if (model !== null) config.model = model;
    if (effort !== null) config.model_reasoning_effort = effort;
    return JSON.stringify(config);
  }

  async function launch(input: RuntimeLaunchInput): Promise<LaunchedAgent | Failure | Unavailable> {
    const adapter = await locateAdapter();
    if (!adapter) return failure(t('launch.missing'), true);
    const cli = await cliOf(adapter);
    if (!cli) return failure(t('probe.no_codex'), true);
    let signIn = (await signIns.told(cli)).signIn;
    if (notSignedIn(signIn) !== null) signIn = (await signIns.told(cli, true)).signIn;
    const reason = notSignedIn(signIn);
    if (reason !== null) return failure(reason, true);
    await writeScripts();
    const definition = parseAgentDefinition(input.agentDefinition);
    const defined = isEmptyDefinition(definition) ? null : definition;
    const model = input.model?.modelId ?? (defined?.model && defined.model !== 'inherit' ? defined.model : null);
    const effort = input.model?.settings.effort;
    const folder = await skillsFolders.handed(input.skills ?? [], machine.now());
    const environment: Record<string, string> = {
      ...input.environment,
      FRONTIER_CODEX_LAUNCH: JSON.stringify({
        command: adapter.command.command,
        args: adapter.command.args,
        instructions: defined && defined.body !== '' ? defined.body : null,
        directories: folder ? [folder.path] : [],
        hold: folder?.hold ?? null,
      }),
    };
    const config = configOf(input, model, typeof effort === 'string' && effort !== '' ? effort : null);
    if (config !== null) environment.CODEX_CONFIG = config;
    const spawned = await context.spawnAgent({ command: machine.execPath, args: [launcherPath], cwd: input.directory, environment });
    if (!spawned.ok) return spawned;
    return spawned.value;
  }

  void writeScripts().catch((error: unknown) => void context.logger.warn('The launch script could not be written', { reason: String(error) }));

  return { probe, install, launch, quotas };
}
