# Codex

A Frontier Runtime that runs [OpenAI Codex](https://github.com/openai/codex) as
an agent on your workers. It is one of Frontier's Initial Applications, written
against Frontier's Application Interface (`interfaces/application.d.ts`) like
any other Application.

Its id is `github.com/frontierengineer/application-codex`, the repository it is
published from.

Codex needs a ChatGPT plan, such as Plus or Pro, or an OpenAI API key. You sign
in once on each worker, from Frontier's Models view, which runs Codex's own
login there in a terminal you type into. The Runtime never holds or opens your
sign-in.

## What it does

On every worker, the worker bundle:

- **Installs** the Codex ACP adapter, `@agentclientprotocol/codex-acp`, at the
  version this Application pins, into its own directory on the worker with
  npm: the npm beside the Node that runs the worker, which a Frontier build
  carries, else the PATH's. The adapter carries the Codex it was released with,
  as its `@openai/codex` dependency, and drives it as `codex app-server`. A
  `codex-acp` already on the PATH is used instead when it is at least the
  minimum version (`adapterMinimum` in `src/runtime.ts`) and of the same major
  version; the log says which adapter runs, and why one on the PATH was passed
  over. npm is given 10 minutes; a failed or stalled install is said with its
  reason, and Frontier tries it again at longer and longer waits, or when the
  person does. A registry the worker cannot reach is named as unreachable, and
  a firewall's certificate npm does not trust is said as such.
- **Probes** whether Codex is installed and signed in there, and which models
  it offers, by asking Codex itself: it starts the adapter's Codex as
  `codex app-server`, Codex's own protocol on its standard input and output,
  asks `account/read` and `model/list`, and ends it. Of the account only its
  kind and its plan are read; the email address beside them is not. The answer
  is kept until `auth.json` in Codex's home (`CODEX_HOME`, else `~/.codex`)
  changes, Frontier asks for a new one, or ten minutes pass; an answer that
  could not be read is kept one minute. `auth.json` is never opened; only the
  time it last changed is read. Codex is given 20 seconds to answer.
  - A ChatGPT plan is named with its plan, as `ChatGPT Plus`.
  - A key Codex holds is `OpenAI API key`, and Amazon Bedrock is named.
  - A model provider of your own in Codex's configuration that needs no OpenAI
    login counts as signed in.
  - A key in the worker's environment, `CODEX_API_KEY` or `OPENAI_API_KEY`,
    is no login: Codex, asked, says it has none, and this Runtime never signs
    Codex in or writes its `auth.json`.
  - The two ways to sign in are Codex's own: `codex login`, which opens
    chatgpt.com in a browser on the worker, and `codex login --device-auth`,
    which shows a code to enter at chatgpt.com on any device, for a worker
    with no browser. `codex login --with-api-key` takes its key from a pipe
    and refuses one typed into a terminal, so it is not offered; run on the
    worker as `printenv OPENAI_API_KEY | codex login --with-api-key`, it signs
    Codex in all the same.
- **Lists models** as Codex lists them, leaving out those it hides. Models
  named `gpt-<version>-<family>` are grouped by family, as `GPT Astra`, newest
  first, in the order Codex lists the families; any other model is a group of
  its own. Each version's reasoning efforts, with Codex's own description of
  each and its usual one as the default, are its one setting. Each names its
  provider, OpenAI or Amazon Bedrock, as its quotas do, so Frontier's Models
  view counts what its turns used to that provider; on a model provider of
  your own, none is named.
- **Launches** one agent per session with `spawnAgent`, speaking version 1 of
  the Agent Client Protocol. The session's model and reasoning effort are set
  in the adapter's `CODEX_CONFIG` (`model` and `model_reasoning_effort`), over
  a `CODEX_CONFIG` the worker's environment already holds, whose other members
  stay.
- **Tells its quotas** when the Models view asks, which the worker does at most
  once every five minutes. Signed in to a ChatGPT plan, it asks Codex itself,
  `account/rateLimits/read` of `codex app-server`, as Codex's own `/status`
  does: the plan, the share used of each window (the 5-hour session and the
  week, and those of any limit Codex meters apart, named as Codex names it)
  with when each resets, and the credits left. Codex reads its own sign-in; no
  token passes through this Application, and neither the email address nor the
  account id is told. A key or Amazon Bedrock is billed per token, said
  without asking for quotas; signed out, or on a model provider of your own,
  there is no account; limits Codex could not fetch are unavailable, with
  Codex's own words as the reason. Codex is given 30 seconds.
- **Ties Frontier's permission modes** to the adapter's own modes, as data in
  `contributions.json` (`permissionModes`), and Frontier sets the mode:
  - *Ask for approval* puts Codex in `read-only`, where it asks before every
    edit and before reaching the network; it reads files and runs commands
    that only read inside its sandbox without asking.
  - *Auto* puts it in `agent`, which the adapter calls Auto review: Codex's
    own reviewer allows what it judges safe inside the workspace and asks
    about the rest.
  - *Allow everything* puts it in no mode. Codex starts in the mode its own
    configuration names, else in `agent`, and Frontier allows whatever it
    asks.

Codex has no agent definitions and loads Skills from directories, and the
Worker sends neither, so a small launcher sits between the Worker and the
adapter. It passes every message through untouched, except that it adds to
`session/new`, `session/load`, `session/resume` and `session/fork`:

- An agent definition's instructions, as `systemPrompt` in append mode, after
  any the request already holds. The adapter appends them to your own
  developer instructions.
- The session's Skills, as one more entry of `additionalDirectories`: a folder
  in this Application's own directory on the worker holding a copy of each
  Skill's folder under `.agents/skills/<name>/`, where Codex loads the Skills
  of a directory from. Codex knows each as `$<name>`. The same Skills with the
  same files are the same folder, and other Skills or files make another, so
  the folder a running session was handed never changes. A Skill whose name
  holds anything but letters, digits, `_` and `-`, whose name an earlier Skill
  has, or whose folder holds no `SKILL.md` is left out, and the log says why.
  A session with no Skills gets no folder.

An agent definition's model is the session's model when the session names
none. Its `tools` and `disallowedTools` name nothing Codex has, so they limit
only Frontier's own tools, which the Frontier MCP Server leaves out itself.

The launcher is a process `spawnAgent` started, so a session survives a reload
of this Application as the interface promises. While it runs it holds its
session's folder of Skills with a file named by its process id; a launch
removes every folder that no running launcher holds and no launch handed in
the last 10 minutes.

The surface bundle's **configuration view** shows Codex's state on every worker
and its models. It is plain HTML and `frontier-*` elements, drawn by Frontier's
Design System in the person's own appearance.

## What is proven, and with what

The tests run against stand-ins. Beyond them, on 22 December 2026 this Runtime
was run against the real adapter 2.17.0 and the real Codex 0.179.0 it carries,
with an empty `CODEX_HOME` and a key that is no key, and never with an account:

- Signed out, the probe answered not signed in with Codex's real models, the
  quotas answered no account, and a launch was refused.
- With the made-up key, held by Codex, the
  probe answered `OpenAI API key`, the quotas answered billed per token, and a
  launch reached `session/new`, which answered the four modes above, the model
  and effort the session asked for, and the handed Skill as `$tidy`. The
  session then took `read-only` and `agent` as its mode, and a model by the
  id the probe lists it under.
- The adapter's real answers to `initialize` and `session/new`, and its
  session updates, pass the schema check of Frontier's Worker.

Not proven, as each needs an account: signing in with a ChatGPT plan from the
Models view, the quotas of a ChatGPT plan as Codex answers them (the test's
answer follows the types `codex app-server generate-ts` writes), and a Turn.

## Layout

| Path | What |
| --- | --- |
| `contributions.json` | The Application as data: its runtime, the Codex mode each permission mode puts it in, and its configuration view. |
| `worker.ts`, `src/runtime.ts` | The runtime: probe, install, launch and quotas. |
| `src/appserver.ts` | Asking `codex app-server` over Codex's own protocol, with a deadline. |
| `src/signin.ts` | Asking Codex whether it is signed in and which models it offers, and the ways to sign in. |
| `src/models.ts` | Turning Codex's models into the interface's models. |
| `src/quotas.ts` | Turning what Codex tells of its plan's limits into the interface's quotas. |
| `src/definition.ts` | Reading an agent definition's front matter. |
| `src/skills.ts` | The folder that hands a session's Skills to Codex, and removing those no session holds. |
| `src/scripts.ts` | The launcher, written to the worker. |
| `src/installer.ts`, `src/machine.ts`, `src/version.ts` | Finding npm, running installs once at a time and naming a registry that cannot be reached, running processes with a deadline, and judging a version found on the PATH. |
| `surface.ts`, `src/status-view.ts` | The configuration view. |
| `translations.json` | Every message a person reads, by token. |
| `test/` | Unit tests, with a fake npm, a fake adapter speaking ACP and a fake Codex speaking its app server's protocol, and a browser test of the configuration view. |

## Developing

The Application is checked the way it ships, against a Frontier checkout:

```sh
npm test            # or: node scripts/check.mjs
```

It type-checks every bundle against the checkout's Application Interface
(`interfaces/application.d.ts`), runs the tests with Node's test runner, and
bundles each entry file the way the Host does. It finds the checkout at
`../../frontier` (a `frontier` beside the directory holding this repository), or
at `FRONTIER_REPO`, and borrows TypeScript, esbuild, Playwright and Node's types
from it, so that checkout's dependencies must be installed. It needs Node.js
22.6 or later. No test reaches the network, calls a model or installs anything:
npm, the adapter and Codex are fakes under `test/fixtures/`.

The browser test draws the configuration view inside the Design System the
checkout provides, in the dark and the light scheme; with `VIEW_SHOTS=<directory>`
it keeps a screenshot of each.

To try it in Frontier itself, put this repository in the `applications`
directory beside a Frontier checkout, as `codex`; a Source Build of that
checkout carries every Application there as an Initial Application, so a new
installation starts with it. From the checkout, `bash modcon/scripts/tool.sh ui
--remake --applications <that directory>` makes the Electron app with them and
photographs it.

## License

MIT, as `LICENSE` states.
