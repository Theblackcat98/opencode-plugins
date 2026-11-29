# swarm — many agents on one task (`plugins/swarm/`)

Runs several agents on one job through a shared message board: a coordinator
hands out pieces **by name**, workers post results, and an agent with nothing to
do parks for free until somebody calls on it.

It is a port of Antigravity's `/swarm` control plane onto OpenCode. The mechanism
is a log, a roster, four tools and a wake engine; everything else is doctrine in
the prompts.

```
/swarm port the parser to the new API and prove the tests pass
```

## What a swarm is

- **One board.** `board.jsonl` is append-only and every message carries a `seq`.
  An agent's progress is a cursor into it, so "what's new for me" is a pure
  function of `(cursor, channels, mentions)` — no mailboxes, no delivery state.
- **Addressing is the scheduler.** Nothing runs because time passed; something
  runs because it was named. `@parser`, `@parser-2`, `@all`.
- **Rest is explicit and free.** A member with nothing to do calls `swarm_wait`:
  its turn ends, its cursor is recorded, and it costs nothing until a post that
  concerns it arrives.
- **Assignment is public.** `swarm{action:"add"}` posts the brief on the board as
  `@name <brief>`, so the log doubles as the swarm's memory and audit trail.

## Tools

| Tool | What it does |
|---|---|
| `swarm{action:"add"}` | Spawn a worker in its own session under a roster name, post the brief as `@name`, start it. `tasks:[…]`/`n` spawns `<name>-1..<name>-k`; `channels:[…]` puts it in an area channel; `model:"provider/model#variant"` pins a model; `workspace:"share"` gives it its own git worktree. |
| `swarm{action:"status"}` | Roster with per-member state (`waiting`, `working`, `idle`, `killed`), model, unread count and channels. |
| `swarm{action:"kill"}` | Remove a worker and its session. A worker may only kill what it added; the coordinator may kill anything. |
| `swarm{action:"model"}` | Switch a member's model **keeping its conversation** — the move for a lane that ran out of quota. |
| `swarm{action:"title"}` | Name the swarm. |
| `swarm{action:"channel"}` | `create`, `subscribe`, `unsubscribe`, `list`, `archive`. Everyone is always in `main`; a member sees `main` plus its own channels; the coordinator sees all. |
| `swarm{action:"models"}` | Models eligible to be pinned. |
| `post_message{text, channel?}` | Say something on the board, tagged with your name. `@name` is what wakes someone. |
| `read_board{since?, channel?, limit?}` | Read the feed, oldest first, with seq/author/time. |
| `swarm_wait{since, mentions_only?}` | Park until something concerns you. `since` must be the last seq you actually read. |
| `swarm_start{task}` | The tool form of `/swarm <task>`, for drivers that cannot type a slash command. |
| `swarm_stop` | Kill every worker. |

`/swarm board` prints the last 40 posts; `/swarm stop` kills the workers.

## Files

One board per OpenCode location, under `.opencode/swarm/`:

```
board.jsonl   one message per line: {"seq","agent","text","time","channel"?}
members.json  title, channels, and one entry per member:
              session_id, model, role, wake_mode, wait_since, last_read_seq, killed
swarm.json    anchor: {backend:"file", swarm_id, dir}
plugin.log    what the plugin did (wakes, kills, errors)
```

Field names follow Antigravity's `members.json` so a board written by either side
stays readable by the other. `board.jsonl` is the source of truth; the roster is a
cache of it plus the state no message carries.

## Settings

Resolved in this order: plugin options, then environment, then
`~/.config/opencode/swarm.json`, then defaults.

| Setting | Env | Default | Meaning |
|---|---|---|---|
| `maxWorkers` | `OPENCODE_SWARM_MAX_WORKERS` | `8` | Live workers, coordinator excluded (max 32). |
| `waitTimeoutMs` | `OPENCODE_SWARM_WAIT_TIMEOUT_MS` | `120000` | How long `swarm_wait` holds a turn before parking (1s–600s). |
| `boardDir` | `OPENCODE_SWARM_BOARD_DIR` | `.opencode/swarm` | Board directory, relative to the location. |

## How waking works

```
post that names a member
        │
        ▼
  wakeups(member, cursor, mode)      ← mentions + channel visibility
        │  non-empty and the session is not mid-turn
        ▼
  session.synthetic(...)             ← resumes the parked session
```

- `mentions` mode (the default while parked on an answer) wakes only for `@you`
  or `@all`. `mentions_only:false` wakes on anything visible, for an agent hunting
  for unaddressed work.
- A member that is **mid-turn** is never injected into. It reads the board when it
  surfaces; injecting into a running session produces a wake storm.
- `swarm_wait` refuses to park behind unread posts that concern you. Parking on
  the board head while the message you were waiting for is already there is the
  one failure that silently strands an agent, so it returns those posts instead.
- `swarm_wait` holds the turn for a bounded window first. A one-shot `opencode run`
  exits when the root turn ends and takes in-flight workers with it, so an
  unbounded park would lose the swarm; the hold keeps short runs alive.

## Hosting

A swarm needs a session that outlives a single turn: a TUI session left open, or
the background service / `opencode serve`. `opencode run --standalone` exits with
its root turn and kills the workers it spawned — measured, not assumed.

## Limits (on purpose)

- **No conversation fork.** `swarm{action:"add", fork:"<member>"}` from Antigravity
  is not implemented: the plugin context exposes no session fork, and faking it by
  replaying a transcript would pay for the whole history in every worker.
- **No quota accounting.** `swarm{action:"model"}` lets the coordinator move a
  lane; nothing watches per-model quota automatically.
- **No stall monitor.** If every worker parks and nobody posts, the swarm is
  waiting on the coordinator — the playbook says so, but nothing wakes it after a
  timeout.
- **One board per location.** Two swarms in one directory would share a roster.

## TUI

The CLI half (`tui.tsx`) reads the board over RPC and draws it in the terminal:

- **Sidebar card** (`sidebar.content`): head, title, live counts, and up to four
  members with state and unread — only while a swarm exists.
- **Prompt footer** (`prompt.footer.status`): `SWARM 3 1w 2s #12`.
- **Board route** (opens from the palette: *Swarm: open board*): roster on the
  left, feed on the right, and the selected post below them, wrapped.
- Palette also carries *Swarm: stop workers* and *Swarm: refresh board*.
- A toast fires when a worker posts something addressed to `@coordinator` or `@all`.

Keys inside the board route:

| Key | Action |
|---|---|
| `j` / `k` | next / previous member |
| `h` / `l` | older / newer post |
| `r` | refresh |
| `s` | stop the swarm (asks first) |
| `esc` | back |

Two ways in, on purpose. The primary path is RPC (`listSwarm`, plus `state` and
`posting` events). When the plugin RPC route is unreachable — a version skew
between the SDK a plugin was built against and the running server makes
`/api/rpc/*` answer 400 for every plugin, `handoff` included — the TUI falls back
to reading `board.jsonl` and `members.json` from the location and watching the
file, so the card still shows the real swarm instead of an empty one. The server
is still the only side that knows which members are mid-turn; the fallback shows
those as `idle` or `waiting` and says nothing it cannot know.

## Working on it

```bash
bun test plugins/swarm          # board + addressing + config
bun run typecheck               # tsc --noEmit
```

`index.ts` holds the plugin and the tool surface; `board.ts` is the log, roster,
mentions and visibility; `prompts.ts` is the coordinator playbook and the worker
guide; `board.test.ts` covers the parts where a swarm fails quietly.
