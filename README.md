# opencode-plugins

OpenCode V2 plugins developed here. Each plugin lives under `plugins/<name>/`
with a server half (`index.ts`) and a CLI half (`tui.tsx`), plus a shared RPC
contract (`rpc.ts`) where the two halves need to talk. `opencode-go-usage` is
TUI-only and keeps an inert server half so the directory keeps the same shape.

## Plugins

### goal — autonomous goal mode (`plugins/goal/`)

Drives the agent autonomously until a verifiable objective is reached.

- `/goal <objective> [--check "<command>"] [--max <N>]` starts goal mode,
  `/goal status` reports state, `/goal stop` ends it.
- A watchdog verifies claims: a deterministic check command when `--check`
  is given, otherwise an LLM judge over the transcript.
- `--check` runs the command you give it **through the system shell**, in the
  project directory, with a 10-minute timeout and no sandbox. Only pass
  commands you would run yourself.
- `goal_complete` / `goal_block` tools let the agent declare completion or
  report being blocked; the verifier arbitrates. They are registered once but
  filtered per model request, so they appear only in the root session that owns
  an active goal — not in forked sessions, finished goals, or subagents.
- Goal state survives restarts via `ctx.storage`; the contract ships as a
  system instruction on every model call so transcripts stay clean.
- Session-scoped permission rules deny dangerous shells and confine external
  directory access; subagent sessions share the policy but only the root
  session may settle the goal.
- The TUI half shows a sidebar card, prompt status dot, detail panel, and
  route, with toasts and notifications on verification.
- When the LLM judge returns no parseable verdict after a retry, the raw
  output is kept in plugin storage under `goal/debug/<sessionID>` and a
  truncated excerpt goes into the agent's next-action message instead of a
  bare retry loop.

`agents/goal-runner.md` is the agent profile goal sessions switch to.

### handoff — continue work in a fresh session (`plugins/handoff/`)

Backs the `/handoff` command. The running agent writes the summary itself, so no
extra summarization call is needed; the plugin only does what an agent cannot do
for itself: create a fresh root session in the location and seed it with the
summary as a synthetic, non-resuming message. The old session is never mutated.

- `handoff` tool exposes the summary to the agent; the server half creates and
  seeds the session, then announces it over RPC.
- The TUI half navigates into the new session, with `listPending` as the
  recovery path for a handoff this terminal was not attached for.
- Durable storage records the last handoff it moved to, so restarting the TUI
  never drags the user back into an old session.
- Registers no keymap layer on purpose: an optional feature must never be able
  to fail `setup()`.

### research — sourced web research (`plugins/research/`)

One research surface over four backends: **Tavily** (agent-shaped web search,
site mapping), **Exa** (neural/semantic search, find-similar-by-URL),
**Firecrawl** (scrape, crawl, structured extraction) and **Jina AI** (URL to
LLM-ready markdown, works without an API key). Full details in
`plugins/research/README.md`.

- Seven tools under the `research` namespace: `search`, `find_similar`,
  `sources`, `read`, `crawl`, `map` and `extract`.
- The point of the plugin is the routing block, a system instruction that tells
  the model which backend fits which job, and in what order to work. It is
  rebuilt from the backends that actually have credentials, so a route without
  a key is never advertised. It is injected only for an active `/research`
  brief (or with `routingAlways`), not on every model call in every session.
- `research_search` takes an `engine` parameter (`auto`, `neural`, `keyword`)
  so the model can deliberately ask for semantic search on conceptual or
  academic questions instead of always going to the keyword engine.
  `mode: "merge"` queries two engines and returns the deduplicated union,
  labelled with every engine that found each result. Give each lane its own
  query in `queries`; Exa also takes an `objective` for its ranking and summary.
- Each tool falls back through its backends in order and names the one that
  answered. Jina is the last-resort reader, so `read` works with no
  credentials at all. Jina's own lack of domain/time filters is handled
  explicitly: domains are filtered locally, and the filters it cannot apply are
  named in the output.
- Provider calls retry `429`/`5xx` with bounded exponential backoff, honour
  `Retry-After`, and never retry a `4xx`, a timeout or an abort.
- `research_read` caches pages for 24 hours (keyed by backend, URL and output
  options) and says when a page came from the cache.
- A per-session source ledger records what was actually read;
  `research_sources` lists it, so the final source list is not reconstructed
  from memory. `/research stats` shows counters per backend plus cache hits.
- `/research <question>` starts a sourced task: the question is durable, and a
  stricter contract (cite every claim, prefer primary sources, never guess)
  rides along as a system instruction and survives compaction.
- Web tools refuse private, loopback and metadata addresses by default, so the
  agent cannot be pointed at a cloud metadata service. The guard is hostname
  based; it stops accidents, not a determined SSRF. The plugin never fetches
  a URL itself, the provider does, so a local DNS check would not close that
  gap.
- Server half only: nothing to render, nothing to share between processes.

### notify — ntfy push when a generation ends (`plugins/notify/`)

A hook on the server event stream: when a model's generation ends, one ntfy
message is published with the title of the chat, so a long run can be checked
from a phone. Full details in `plugins/notify/README.md`.

- The notification title is the chat title. The body says how the run ended
  (`finished`, `failed`, `stopped`), how long it took, and where it ran.
- The trigger is the server's `session.execution.*` events, the same ones the
  built-in terminal notification uses. The run length is measured from
  `session.execution.started` to the terminal event.
- A user interrupt (escape) is not reported; a failure, a timeout or an
  inactivity stop is.
- Subagent sessions are skipped by default. A session is reported by the plugin
  instance that owns its project, so one run is one message even when several
  projects are open. `allLocations` (option) turns that filter off.
- Settings come from the plugin options in `opencode.json`, then the
  environment, then the config file `~/.config/opencode/notify.json`, then the
  defaults. The config file is the way to configure a plugin that was
  installed as a directory, and it is read again for every run, so a change
  applies without a restart.
- `server`, `topic`, `token` and `priority` point it at another ntfy instance
  or a private topic. The default is `https://ntfy.sh` and the topic
  `theblackcat`.
- The title is RFC 2047 encoded when it is not plain ASCII, because an HTTP
  header cannot carry arbitrary UTF-8.
- The topic is public, so the message carries only the chat title, the
  outcome, the run length and the directory. Nothing else is sent.
- Server half only: nothing to render, nothing to share between processes.

### opencode-go-usage — Go quota in the sidebar (`plugins/opencode-go-usage/`)

Shows OpenCode Go usage in the session sidebar: percent used for the rolling
(5 hour), weekly, and monthly windows, matching the Console dashboard. The bar
is twenty flex segments, so it spans whatever width the sidebar gives it, and it
is coloured green/amber/red by usage band.

- Reads a Go credential from the `opencode-go` connection, or from the Console
  connection (`opencode`) when that is what the workspace has; a `/connect` Go
  API key works too. `OPENCODE_GO_API_KEY` overrides both.
- Prefers the Console status endpoint (the data the dashboard renders, and the
  only one that reports dollars), falling back to the zen usage endpoint, which
  is all a Go API key can read.
- Commands: `Show OpenCode Go usage` (detail dialog with dollars, reset times,
  plan, and which endpoint answered), `Refresh OpenCode Go usage`, and the
  `/go-usage` slash command.
- On a failed poll the last good reading stays visible, marked stale. Both
  endpoints are undocumented, so the file header documents their shapes and a
  public usage API is still an open upstream feature request (#16017, #31084).
- Pure helpers (`parseZenUsage`, `parseConsoleStatus`, `selectCredential`,
  `filledSegments`, `severity`, `detailText`) are exported for `bun test`.

### workflow — multi-subagent workflow engine (`plugins/workflow/`)

One script orchestrates several subagent sessions, drawn as a phase graph, with
artifacts the user keeps. Modelled on ZCode's dynamic workflows.

- `/workflow <task>` loads the `workflow` skill and drives the plan → confirm →
  run → report loop.
- Tools: `workflow_plan`, `workflow_create` (confirm-gated), `workflow_get`,
  `workflow_list`, `workflow_wait`, `workflow_stop`, `workflow_amend`,
  `workflow_save`, `workflow_list_saved`.
- Scripts are JavaScript function bodies (TypeScript accepted via Bun's
  transpiler) against a facade: `agent().ask` / `askJSON`, `phase`, `world.run`,
  `files`, `git`, `report`, `artifact.*`, `channel`, `future`.
- Every run journals its asks; `workflow_amend` replays unchanged asks from
  cache, so a revision pays only for what changed.
- The TUI half draws the run as a layered character-cell canvas (fullscreen),
  a phase spine (side panel), a one-line chain in the prompt footer and a
  sidebar card, with a phase inspector, artifact viewer, click-to-select nodes,
  palette commands and toasts.
- Full reference and design guide: [`docs/workflow-plugin.md`](docs/workflow-plugin.md).
- Short usage summary and limits: `plugins/workflow/README.md`.

### swarm — many agents on one task (`plugins/swarm/`)

Runs several agents on one job through a shared message board: the coordinator
hands out pieces by name, workers post results, and an idle agent parks for free
until somebody calls on it. A port of Antigravity's `/swarm` control plane.

- `/swarm <task>` starts it, `/swarm board` prints the last posts, `/swarm stop`
  kills the workers. `swarm_start` is the tool form, for drivers that cannot type
  a slash command.
- The TUI half adds a sidebar card (roster, states, unread), a prompt-footer
  summary, and a fullscreen board route with a roster pane, a feed pane and the
  selected post — plus palette commands to open it, refresh it, or stop the swarm.
- Tools under the `swarm` namespace: `swarm` (`add`, `status`, `kill`, `model`,
  `models`, `title`, `channel`), `post_message`, `read_board`, `swarm_wait`,
  plus `swarm_start` / `swarm_stop`.
- State is two readable files per location — `board.jsonl` (append-only, one
  `seq` per message) and `members.json` (roster with each member's session, model,
  wake mode and read cursor). Names match Antigravity's, so boards stay portable.
- Addressing is the scheduler: `@name` is what wakes a parked member, and
  `swarm_wait` parks with an honest cursor so a wake is never slept through.
  Waking uses `session.synthetic`, so agent traffic never looks like the user.
- `workspace:"share"` gives an author its own git worktree; `tasks`/`n` spawns a
  numbered group; `model` pins or switches a worker's model keeping its
  conversation.
- Needs a session that outlives a turn (TUI or the service): a one-shot
  `opencode run` exits under its own workers.
- Full usage, settings and limits: `plugins/swarm/README.md`.

## Install a plugin for local use

Copy the plugin directory into your OpenCode config (the reference layout is
`plugins/handoff`, the same shape as `~/.config/opencode/plugins/`):

```sh
cp -r plugins/goal ~/.config/opencode/plugins/goal
cp -r plugins/handoff ~/.config/opencode/plugins/handoff
cp -r plugins/research ~/.config/opencode/plugins/research
cp -r plugins/notify ~/.config/opencode/plugins/notify
cp -r plugins/opencode-go-usage ~/.config/opencode/plugins/opencode-go-usage
cp -r plugins/workflow ~/.config/opencode/plugins/workflow
cp -r plugins/swarm ~/.config/opencode/plugins/swarm
```

Restart the OpenCode service (`opencode service restart`) so the server half
reloads. No package publishing step is needed for local use.

## Development

```sh
bun install          # install dependencies
bun test             # run unit tests (bun:test)
bun run typecheck    # tsc --noEmit
```

- SDK: `@opencode/plugin` ^2.0.26. Server API: `Plugin` from
  `@opencode/plugin`; CLI API: `Plugin`, `usePlugin` from
  `@opencode/plugin/tui`; RPC: `Rpc` from `@opencode/plugin/rpc`.
- Pure helpers live at module scope and are exported through `internals` for
  unit tests; setup closures hold runtime state.
- Full API reference: https://opencode.ai/v2/docs/build/plugins (plus
  `/build/plugins/cli` and `/build/plugins/rpc`).
