import { spawn } from 'node:child_process';
import { delimiter, dirname } from 'node:path';
import { type Command, type Machine, homeOf, lastLines } from './machine.ts';

// `codex app-server` speaks Codex's own JSON-RPC on its standard input and
// output, one message a line: the protocol its own interface and its ACP
// adapter drive it with. It answers nothing before `initialize`.

export interface Request {
  method: string;
  params?: unknown;
}

export type Answer = { result: unknown } | { error: string };
export type Asked = { ok: true; answers: Answer[] } | { ok: false; reason: string };

export interface AskOptions {
  cwd?: string;
  // Ended when it has not answered every request by then.
  timeoutMilliseconds: number;
}

const client = { name: 'frontier', title: 'Frontier', version: '1.0.0' };
const endsWithinMilliseconds = 2_000;

// Starts the Codex at command as an app server, asks it each request, and
// ends it. Nothing is thrown: a Codex that cannot be started, exits early or
// does not answer in time is a reason.
export function ask(machine: Machine, command: Command, requests: readonly Request[], options: AskOptions): Promise<Asked> {
  return new Promise((done) => {
    const path = [dirname(machine.execPath), machine.env.PATH ?? ''].filter(Boolean).join(delimiter);
    const child = (() => {
      try {
        return spawn(command.command, [...command.args, 'app-server'], { cwd: options.cwd ?? homeOf(machine), env: { ...machine.env, PATH: path }, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (thrown) {
        return thrown instanceof Error ? thrown : new Error(String(thrown));
      }
    })();
    if (child instanceof Error) {
      done({ ok: false, reason: child.message });
      return;
    }
    const answers: (Answer | undefined)[] = requests.map(() => undefined);
    let buffer = '';
    let stderr = '';
    let settled = false;
    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const settle = (asked: Asked) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      child.stdin.end();
      const ending = setTimeout(() => child.kill('SIGKILL'), endsWithinMilliseconds);
      ending.unref();
      child.once('close', () => clearTimeout(ending));
      done(asked);
    };
    const deadline = setTimeout(() => {
      child.kill('SIGKILL');
      settle({ ok: false, reason: `it did not answer within ${options.timeoutMilliseconds / 1000} s` });
    }, options.timeoutMilliseconds);
    const read = (line: string) => {
      let message: { id?: unknown; result?: unknown; error?: { message?: unknown } };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        return;
      }
      if (message === null || typeof message !== 'object' || typeof message.id !== 'number' || 'method' in message) return;
      const answer: Answer = message.error ? { error: typeof message.error.message === 'string' ? message.error.message : JSON.stringify(message.error) } : { result: message.result };
      if (message.id === 0) {
        if ('error' in answer) {
          settle({ ok: false, reason: answer.error });
          return;
        }
        send({ method: 'initialized' });
        requests.forEach((request, index) => send({ id: index + 1, method: request.method, ...(request.params === undefined ? {} : { params: request.params }) }));
      } else if (message.id >= 1 && message.id <= answers.length) answers[message.id - 1] = answer;
      if (message.id !== 0 || answers.length === 0) {
        if (answers.every((each) => each !== undefined)) settle({ ok: true, answers: answers as Answer[] });
      }
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim() !== '') read(line);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => (stderr = `${stderr}${chunk.toString('utf8')}`.slice(-4_000)));
    child.stdin.on('error', () => undefined);
    child.on('error', (error) => settle({ ok: false, reason: error.message }));
    child.on('close', (code) => settle({ ok: false, reason: lastLines(stderr) || `it exited with code ${code} before it answered` }));
    send({ id: 0, method: 'initialize', params: { clientInfo: client } });
  });
}
