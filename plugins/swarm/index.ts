/**
 * Swarm Plugin (OpenCode V2)
 *
 * Runs several agents on one task over a shared message board, the way a team
 * works: a coordinator hands out pieces by name, workers post results, and an
 * idle agent costs nothing until somebody calls on it.
 *
 * This is a port of Antigravity's `/swarm` control plane (`native_swarm`) onto
 * OpenCode. The mechanism is deliberately small:
 *
 *   board.jsonl    append-only log, one {"seq","agent","text","time"} per line
 *   members.json   roster: one session, model, wake mode and read cursor per member
 *   four tools     swarm, post_message, read_board, swarm_wait
 *   a wake engine  a post that names a parked member resumes its session
 *
 * The unit of coordination is an `@mention`; the unit of rest is a cursor. A
 * member that has nothing to do parks (its turn ends, its cursor is recorded) and
 * is woken by `session.synthetic` when a message concerns it — never by polling,
 * which costs a generation every time.
 *
 * V2 API used (verified against @opencode/plugin 2.4.2):
 *   ctx.tool.transform + JSON Schema input       tool registration
 *   ctx.command.transform                        the /swarm command
 *   ctx.session.create/prompt/synthetic/context  spawn, assign, wake, read
 *   ctx.session.remove/switchModel/move          kill, model pinning, worktrees
 *   ctx.event.subscribe({ types })               turn boundaries
 *   ctx.storage                                  a pointer to the last board
 *   ctx.location.directory                       one swarm per location
 *
 * Deliberately NOT supported: forking a member's conversation (the plugin context
 * exposes no session fork), quota accounting, and a stall monitor. See README.
 */

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"
import {
	Board,
	BROADCAST,
	COORDINATOR,
	MAIN_CHANNEL,
	checkName,
	channelsOf,
	formatMessages,
	normalizeName,
	type Member,
	type Roster,
	type SwarmMessage,
	type WakeMode,
} from "./board.js"
import { coordinatorPlaybook, statusText, wakeText, workerGuide } from "./prompts.js"
import { Swarm } from "./rpc.js"
import { buildSnapshot, type SwarmPostView, type SwarmSnapshot } from "./view.js"

/* ------------------------------------------------------------------ config */

export interface SwarmConfig {
	/** Hard ceiling on live workers. The coordinator's own session is not counted. */
	readonly maxWorkers: number
	/** How long `swarm_wait` holds a turn before parking (bounded; ms). */
	readonly waitTimeoutMs: number
	/** Board directory, relative to the location or absolute. */
	readonly boardDir: string
}

export const DEFAULT_CONFIG: SwarmConfig = {
	maxWorkers: 8,
	waitTimeoutMs: 120_000,
	boardDir: ".opencode/swarm",
}

const MIN_WAIT_MS = 1_000
const MAX_WAIT_MS = 600_000
const WAKE_POLL_MS = 400
/** A session that starts this soon after a wake is the wake arriving. */
const WAKE_SETTLE_MS = 1_500

export const isSwarmConfig = (value: unknown): value is Partial<SwarmConfig> =>
	typeof value === "object" && value !== null && !Array.isArray(value)

/** `ctx.options`, then `OPENCODE_SWARM_*`, then `~/.config/opencode/swarm.json`. */
export function resolveConfig(
	options: Record<string, unknown> | undefined,
	env: Record<string, string | undefined>,
	file: Partial<SwarmConfig> | undefined,
): SwarmConfig {
	const pick = <K extends keyof SwarmConfig>(key: K, envName: string, coerce: (raw: string) => SwarmConfig[K] | undefined): SwarmConfig[K] => {
		const fromOptions = options?.[key]
		if (typeof fromOptions === typeof DEFAULT_CONFIG[key]) return fromOptions as SwarmConfig[K]
		const raw = env[envName]
		if (raw !== undefined && raw !== "") {
			const value = coerce(raw)
			if (value !== undefined) return value
		}
		const fromFile = file?.[key]
		if (typeof fromFile === typeof DEFAULT_CONFIG[key]) return fromFile as SwarmConfig[K]
		return DEFAULT_CONFIG[key]
	}

	const toInt = (raw: string) => {
		const n = Number.parseInt(raw, 10)
		return Number.isFinite(n) ? n : undefined
	}

	return {
		maxWorkers: pick("maxWorkers", "OPENCODE_SWARM_MAX_WORKERS", toInt),
		waitTimeoutMs: pick("waitTimeoutMs", "OPENCODE_SWARM_WAIT_TIMEOUT_MS", toInt),
		boardDir: pick("boardDir", "OPENCODE_SWARM_BOARD_DIR", (raw) => raw),
	}
}

export function clampConfig(config: SwarmConfig): SwarmConfig {
	return {
		maxWorkers: Math.min(Math.max(config.maxWorkers || DEFAULT_CONFIG.maxWorkers, 1), 32),
		waitTimeoutMs: Math.min(Math.max(config.waitTimeoutMs || DEFAULT_CONFIG.waitTimeoutMs, MIN_WAIT_MS), MAX_WAIT_MS),
		boardDir: config.boardDir?.trim() || DEFAULT_CONFIG.boardDir,
	}
}

function readConfigFile(path: string): Partial<SwarmConfig> | undefined {
	if (!existsSync(path)) return undefined
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
		return isSwarmConfig(parsed) ? (parsed as Partial<SwarmConfig>) : undefined
	} catch {
		return undefined
	}
}

/* ------------------------------------------------------------- tool inputs */

export interface AddInput {
	name?: unknown
	brief?: unknown
	model?: unknown
	n?: unknown
	tasks?: unknown
	workspace?: unknown
	channels?: unknown
}

export interface SwarmInput extends AddInput {
	action?: unknown
	title?: unknown
	op?: unknown
	channel?: unknown
	topic?: unknown
	target?: unknown
}

export interface PostInput {
	text?: unknown
	channel?: unknown
}

export interface ReadInput {
	since?: unknown
	channel?: unknown
	limit?: unknown
}

export interface WaitInput {
	since?: unknown
	mentions_only?: unknown
	timeout_ms?: unknown
}

const asString = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined)

const asNumber = (value: unknown): number | undefined => {
	const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN
	return Number.isFinite(n) ? n : undefined
}

const asStringArray = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim()) : []

/** `provider/model` or `provider/model#variant`. */
export function parseModelRef(raw: string): { providerID: string; id: string; variant?: string } | undefined {
	const [ref, variant] = raw.split("#")
	const slash = ref?.indexOf("/") ?? -1
	if (!ref || slash <= 0 || slash === ref.length - 1) return undefined
	return {
		providerID: ref.slice(0, slash),
		id: ref.slice(slash + 1),
		...(variant ? { variant } : {}),
	}
}

/** Usage text shown for a bare `/swarm` or a bad action. */
export const USAGE = [
	"Usage:",
	"  /swarm <task>                  start a swarm on this session",
	"  /swarm board                   print the last 40 posts",
	"  /swarm stop                    kill every worker",
	"",
	"Tools, once a swarm is running:",
	"  swarm{action:add|status|kill|models|model|title|channel}",
	"  post_message{text, channel?} · read_board{since?, channel?} · swarm_wait{since}",
].join("\n")

/* ------------------------------------------------------------------ plugin */

export default Plugin.define({
	id: "swarm",
	async setup(ctx) {
		const log = {
			info: (message: string) => console.log(`[swarm] ${message}`),
			warn: (message: string) => console.warn(`[swarm] ${message}`),
		}

		const configPath = join(homedir(), ".config", "opencode", "swarm.json")
		const config = clampConfig(resolveConfig(ctx.options as Record<string, unknown> | undefined, process.env, readConfigFile(configPath)))
		const board = new Board(ctx.location.directory, config.boardDir)
		board.log(`ready dir=${board.dir} maxWorkers=${config.maxWorkers} wait=${config.waitTimeoutMs}ms`)

		// Transient state. All of it resets on restart; the board does not.
		const busy = new Set<string>()
		const memberBySession = new Map<string, string>()
		const recentWakes = new Map<string, number>()

		const remember = () => {
			void ctx.storage
				.set("swarm/last", { dir: board.dir, swarmID: board.roster().swarm_id, at: new Date().toISOString() })
				.catch((error) => log.warn(`could not record the board pointer: ${describe(error)}`))
		}

		/* ------------------------------------------------------------ the view */

		// The TUI half renders whatever this produces. `busy` is the only thing
		// the board cannot tell it: whether a member is mid-turn right now.
		const snapshot = (): SwarmSnapshot =>
			buildSnapshot({ roster: board.roster(), posts: board.posts(), busy, limit: 40 })

		let emitState: (value: SwarmSnapshot) => Promise<void> = async () => undefined
		let emitPost: (value: SwarmPostView) => Promise<void> = async () => undefined
		let pendingState: ReturnType<typeof setTimeout> | undefined

		/** Coalesce: a burst of posts must not become a burst of RPC frames. */
		const broadcast = (post?: SwarmPostView): void => {
			if (post) void emitPost(post).catch((error) => log.warn(`posting emit failed: ${describe(error)}`))
			if (pendingState) return
			pendingState = setTimeout(() => {
				pendingState = undefined
				void emitState(snapshot()).catch((error) => log.warn(`state emit failed: ${describe(error)}`))
			}, 120)
		}

		const memberOf = (sessionID: string | undefined): string | undefined => {
			if (!sessionID) return undefined
			const known = memberBySession.get(sessionID)
			if (known) return known
			for (const [name, member] of Object.entries(board.roster().members)) {
				if (member.session_id === sessionID) {
					memberBySession.set(sessionID, name)
					return name
				}
			}
			return undefined
		}

		const sessionOf = (name: string): string | undefined => board.roster().members[name]?.session_id

		/* ------------------------------------------------------------ waking */

		/**
		 * Resume a parked member with the posts it missed.
		 *
		 * `synthetic` (not `prompt`) on purpose: agent-to-agent traffic must not
		 * look like the user speaking, and it must not fire session prompt hooks
		 * that a goal loop or a policy plugin may own.
		 */
		const wake = async (name: string, text: string, reason: string): Promise<boolean> => {
			const sessionID = sessionOf(name)
			if (!sessionID) return false
			if (busy.has(sessionID)) return false
			const last = recentWakes.get(sessionID)
			if (last !== undefined && Date.now() - last < WAKE_SETTLE_MS) return false
			recentWakes.set(sessionID, Date.now())
			try {
				await ctx.session.synthetic({ sessionID, text, description: reason, metadata: { source: "swarm", member: name } })
				board.log(`wake ${name} (${reason})`)
				board.unpark(name)
				broadcast()
				return true
			} catch (error) {
				board.log(`wake-error ${name} ${describe(error)}`)
				return false
			}
		}

		/**
		 * Give every member whatever arrived for it since its cursor.
		 *
		 * Members that are mid-turn are skipped: they will read the board when
		 * they surface, and injecting into a running session produces a wake
		 * storm that costs a full turn each time.
		 */
		const pump = async (exclude?: string): Promise<void> => {
			const roster = board.roster()
			const head = board.head()
			for (const [name, member] of Object.entries(roster.members)) {
				if (member.killed || name === exclude) continue
				if (busy.has(member.session_id)) continue
				const mode: WakeMode = member.wake_mode ?? "mentions"
				const cursor = member.last_read_seq || 0
				const messages = board.wakeups(name, cursor, mode)
				if (!messages.length) continue
				const woke = await wake(name, wakeText(messages, cursor), `swarm: ${name}`)
				if (woke) board.markRead(name, head)
			}
		}

		/* -------------------------------------------------------------- start */

		const startSwarm = async (sessionID: string, task: string, seed?: { text?: string }): Promise<void> => {
			const roster = board.reset(sessionID)
			remember()
			memberBySession.set(sessionID, COORDINATOR)
			const playbook = coordinatorPlaybook({ coordinator: COORDINATOR, task, title: roster.title })
			board.log(`start coordinator=${sessionID} task=${JSON.stringify(task.slice(0, 80))}`)
			await ctx.session.synthetic({
				sessionID,
				text: seed?.text ? `${playbook}\n\n---\nUser request:\n${seed.text}` : playbook,
				description: `Swarm: ${task.slice(0, 60)}`,
				metadata: { source: "swarm", role: COORDINATOR },
			})
			broadcast()
		}

		const stopSwarm = async (sessionID: string): Promise<string[]> => {
			const roster = board.roster()
			const killed: string[] = []
			for (const [name, member] of Object.entries(roster.members)) {
				if (name === COORDINATOR || member.killed) continue
				try {
					await ctx.session.remove({ sessionID: member.session_id })
				} catch (error) {
					board.log(`kill-error ${name} ${describe(error)}`)
				}
				board.updateMember(name, (m) => {
					m.killed = true
					m.wait_since = 0
				})
				killed.push(name)
			}
			board.log(`stop coordinator=${sessionID} killed=${killed.join(",") || "none"}`)
			broadcast()
			return killed
		}

		/* ---------------------------------------------------------------- add */

		const addWorker = async (caller: string, input: AddInput): Promise<string> => {
			const roster = board.roster()
			const base = normalizeName(asString(input.name) ?? "")
			const check = checkName(base, roster)
			if (!check.ok) return check.error

			const live = Object.values(roster.members).filter((m) => !m.killed && m.role === "worker").length
			const tasks = asStringArray(input.tasks)
			const requested = Math.max(1, Math.min(tasks.length || asNumber(input.n) || 1, config.maxWorkers))
			if (live + requested > config.maxWorkers) {
				return `worker limit reached: ${live} live, ${requested} requested, maxWorkers=${config.maxWorkers}. Kill a finished worker first.`
			}

			const brief = asString(input.brief) ?? ""
			const shared = asStringArray(input.channels)
			const model = asString(input.model)
			const useWorktree = asString(input.workspace) === "share"
			const added: string[] = []

			for (let index = 0; index < requested; index += 1) {
				const name = requested === 1 ? base : `${base}-${index + 1}`
				const own = checkName(name, board.roster(), name === base ? undefined : name)
				if (!own.ok) return own.error
				const slice = requested === 1 ? brief : `${brief}\n\nYour slice: ${tasks[index] ?? `copy ${index + 1} of ${requested}`}`

				let created
				try {
					created = await ctx.session.create({
						title: `swarm: ${name}`,
						location: { directory: ctx.location.directory },
						metadata: { swarm: { member: name, addedBy: caller } },
					})
				} catch (error) {
					return `could not create a session for ${name}: ${describe(error)}`
				}

				const sessionID = String(created.id)

				let workdir: string | undefined
				if (useWorktree) {
					try {
						const worktree = await ctx.worktree.create({ projectID: String(ctx.location.project.id), name: `swarm-${name}` })
						workdir = String(worktree.directory)
						await ctx.session.move({ sessionID, directory: workdir })
					} catch (error) {
						board.log(`worktree-error ${name} ${describe(error)}`)
						workdir = undefined
					}
				}

				const member: Member = {
					session_id: sessionID,
					...(model ? { model } : {}),
					role: "worker",
					wake_mode: "mentions",
					wait_since: 0,
					last_read_seq: board.head(),
					killed: false,
					added_by: caller,
					channels: shared,
					...(workdir ? { workdir } : {}),
				}

				// The roster write is the commit: if it fails, the session is orphaned
				// but never half-announced.
				board.setMember(name, member)
				memberBySession.set(sessionID, name)

				if (model) {
					const ref = parseModelRef(model)
					if (ref) {
						try {
							await ctx.session.switchModel({ sessionID, model: ref })
						} catch (error) {
							board.log(`model-error ${name} ${describe(error)}`)
						}
					}
				}

				// The brief is public: it is posted as the caller, @mentioning the
				// worker, which is both the assignment and the audit trail.
				board.post(caller, `@${name} ${slice}`, shared[0])

				const updated = board.roster()
				void (async () => {
					try {
						await ctx.session.prompt({ sessionID, text: `${workerGuide(name, updated)}\n\n---\nYour assignment:\n${slice}\n\nStart now.` })
						board.log(`briefed ${name} (${sessionID})`)
					} catch (error) {
						board.log(`prompt-error ${name} ${describe(error)}`)
					}
				})()

				added.push(name)
			}
			broadcast()

			const head = board.head()
			return [
				`added ${added.join(", ")} · board head #${head}`,
				`swarm{action:"status"} shows the roster; post_message hands out work by name;`,
				`swarm_wait{since:${head}} parks you until someone posts to you.`,
			].join("\n")
		}

		/* -------------------------------------------------------------- tools */

		await ctx.tool.transform((editor) => {
			editor.namespace({ name: "swarm", description: "A swarm of agents sharing one message board." })

			editor.add({
				name: "swarm_start",
				description:
					"Turn this session into the coordinator of a new swarm working on `task`. Resets the board and roster, registers this session as coordinator, and delivers the coordinator playbook as the next message. The tool form of `/swarm <task>`, for drivers that cannot type a slash command.",
				input: {
					type: "object",
					properties: { task: { type: "string", description: "What the swarm should accomplish." } },
					required: ["task"],
					additionalProperties: false,
				},
				async execute(input, toolCtx) {
					const task = asString((input as { task?: unknown })?.task)
					if (!task) return { content: USAGE }
					await startSwarm(String(toolCtx.sessionID), task)
					return { content: "swarm started; the coordinator playbook follows in the next message." }
				},
			})

			editor.add({
				name: "swarm_stop",
				description: "Kill every worker in this swarm and report what was killed. The coordinator session stays alive.",
				input: { type: "object", properties: {}, additionalProperties: false },
				async execute(_input, toolCtx) {
					const killed = await stopSwarm(String(toolCtx.sessionID))
					return { content: killed.length ? `killed ${killed.join(", ")}` : "no live workers to kill" }
				},
			})

			editor.add({
				name: "post_message",
				description:
					"Post to the swarm's shared board, tagged with your name. Address another agent by name in the text (@parser, @all): naming an agent is what wakes it. Use it to report results, ask for something, or answer a question. Keep posts short — every agent pays for every message in context.",
				input: {
					type: "object",
					properties: {
						text: { type: "string", description: "The message. @name to address one agent, @all for the whole swarm." },
						channel: { type: "string", description: "Channel to post in. Defaults to your own area, or main." },
					},
					required: ["text"],
					additionalProperties: false,
				},
				async execute(input, toolCtx) {
					const args = (input ?? {}) as PostInput
					const text = asString(args.text)
					const me = memberOf(String(toolCtx.sessionID))
					if (!text) return { content: "post_message needs a non-empty `text`." }
					if (!me) return { content: "this session is not a member of the swarm; start one with /swarm <task>." }
					const roster = board.roster()
					const mine = channelsOf(roster, me).filter((c) => c !== "*")
					const channel = asString(args.channel) ?? mine[1] ?? MAIN_CHANNEL
					const message = board.post(me, text, channel)
					// Pump immediately: a post may be the thing another agent is waiting on.
					void pump(me)
					broadcast({
						seq: message.seq,
						agent: me,
						text,
						time: message.time,
						...(message.channel ? { channel: message.channel } : {}),
					})
					const where = channel !== MAIN_CHANNEL ? ` in #${channel}` : ""
					return { content: `posted #${message.seq} as ${me}${where}` }
				},
			})

			editor.add({
				name: "read_board",
				description:
					"Read the swarm's shared board, oldest first. Each message carries a sequence number (seq), the agent that posted it, and the time. Pass `since` (the highest seq you have already read) to get only what came after it. `channel:\"*\"` reads every channel.",
				input: {
					type: "object",
					properties: {
						since: { type: "number", description: "Highest seq already read; only newer messages are returned." },
						channel: { type: "string", description: 'One channel, or "*" for everything.' },
						limit: { type: "number", description: "Maximum messages, newest kept. Default 40." },
					},
					additionalProperties: false,
				},
				async execute(input, toolCtx) {
					const args = (input ?? {}) as ReadInput
					const me = memberOf(String(toolCtx.sessionID))
					const limit = Math.min(Math.max(asNumber(args.limit) ?? 40, 1), 200)
					const messages = board.since(me, asNumber(args.since) ?? 0, asString(args.channel))
					if (!messages.length) return { content: `No new messages. Board head is #${board.head()}.` }
					if (me) board.markRead(me, board.head())
					return { content: formatMessages(messages.slice(-limit)) }
				},
			})

			editor.add({
				name: "swarm_wait",
				description:
					"Park until a message that concerns you is posted. Waiting costs nothing: you consume no tokens while parked, and you wake as soon as a post names you (or @all) arrives. Use it instead of polling the board. Pass `since`: the highest seq you have actually read, not the board's head.",
				input: {
					type: "object",
					properties: {
						since: { type: "number", description: "Highest seq you have actually read." },
						mentions_only: { type: "boolean", description: "Wake only for @you/@all (default true)." },
						timeout_ms: { type: "number", description: `How long to hold the turn before parking (default ${DEFAULT_CONFIG.waitTimeoutMs}, max ${MAX_WAIT_MS}).` },
					},
					required: ["since"],
					additionalProperties: false,
				},
				async execute(input, toolCtx) {
					const args = (input ?? {}) as WaitInput
					const me = memberOf(String(toolCtx.sessionID))
					if (!me) return { content: "this session is not a member of the swarm." }
					const since = asNumber(args.since) ?? 0
					const mode: WakeMode = args.mentions_only === false ? "all" : "mentions"
					const wait = Math.min(Math.max(asNumber(args.timeout_ms) ?? config.waitTimeoutMs, MIN_WAIT_MS), MAX_WAIT_MS)

					// Guard the one mistake that silently strands an agent: parking
					// behind the head while unread posts that concern it are sitting
					// on the board. Return them instead of sleeping through them.
					const missed = board.wakeups(me, since, mode)
					if (missed.length) {
						board.markRead(me, board.head())
						return {
							content: `You have ${missed.length} unread post(s) that concern you since #${since}; parking would sleep through them.\n\n${formatMessages(missed)}\n\nAct on them, then call swarm_wait with the newest seq (${board.head()}).`,
						}
					}

					board.park(me, since, mode)

					// Hold the turn for a bounded window: a one-shot CLI run exits when
					// the root turn ends, and an unbounded sleep would hold the session
					// hostage. If something lands, return it and keep working.
					const deadline = Date.now() + wait
					while (Date.now() < deadline) {
						await sleep(WAKE_POLL_MS)
						const arrived = board.wakeups(me, since, mode)
						if (arrived.length) {
							board.markRead(me, board.head())
							board.unpark(me)
							return { content: `woke on new messages:\n\n${formatMessages(arrived)}` }
						}
					}

					return {
						content: `parked at #${since} (${mode === "all" ? "any visible post" : "only an @mention or @all wakes you"}). End your turn now; do not poll the board.`,
					}
				},
			})

			editor.add({
				name: "swarm",
				description:
					"Manage the swarm. `add` spawns a worker in its own session under a roster name (or `<name>-1..<name>-<k>` with `tasks`/`n`), posts `brief` on the board as an @mention of it, and starts it; a worker starts fresh and sees nothing of this conversation, so the brief must say what it owns and what done looks like. `status` lists the roster, `models` lists eligible models, `model` switches a member's model keeping its conversation, `kill` removes a worker and its session, `title` names the swarm, `channel` creates/subscribes/archives board channels.",
				input: {
					type: "object",
					properties: {
						action: { type: "string", enum: ["add", "kill", "status", "models", "model", "title", "channel"] },
						name: { type: "string", description: "Worker name (add, kill, model)." },
						brief: { type: "string", description: "Everything the new worker gets (add)." },
						model: { type: "string", description: "provider/model or provider/model#variant (add, model)." },
						n: { type: "number", description: "Spawn <name>-1..<name>-n homogeneous copies (add)." },
						tasks: { type: "array", items: { type: "string" }, description: "One slice per copy; shared instructions go in brief (add)." },
						workspace: { type: "string", enum: ["inherit", "share"], description: "inherit = same directory (default); share = own git worktree (add)." },
						channels: { type: "array", items: { type: "string" }, description: "Area channels the worker joins (add)." },
						title: { type: "string", description: "Swarm title (title)." },
						op: { type: "string", enum: ["create", "subscribe", "unsubscribe", "list", "archive"], description: "Channel op (channel)." },
						channel: { type: "string", description: "Channel name (channel)." },
						topic: { type: "string", description: "Channel topic (channel create)." },
						target: { type: "string", description: "Member moved by subscribe/unsubscribe (channel)." },
					},
					required: ["action"],
					additionalProperties: false,
				},
				async execute(input, toolCtx) {
					const args = (input ?? {}) as SwarmInput
					const action = asString(args.action)
					const sessionID = String(toolCtx.sessionID)
					const me = memberOf(sessionID)
					if (!me) return { content: "this session is not a member of the swarm; start one with /swarm <task>." }
					const roster = board.roster()

					if (action === "status") {
						const unread = board.unread(roster)
						const states: Record<string, string> = {}
						for (const [name, member] of Object.entries(roster.members)) {
							states[name] = member.killed ? "killed" : busy.has(member.session_id) ? "working" : member.wait_since ? "waiting" : "idle"
						}
						return { content: statusText(roster, states, unread, board.head()) }
					}

					if (action === "models") {
						try {
							const listed = await ctx.model.list()
							const lines = (listed.data ?? [])
								.slice(0, 60)
								.map((model) => `- ${model.providerID}/${model.id}`)
							return { content: `Available models:\n${lines.join("\n")}` }
						} catch (error) {
							return { content: `could not list models: ${describe(error)}` }
						}
					}

					if (action === "title") {
						const title = asString(args.title) ?? ""
						board.setTitle(title)
						broadcast()
						return { content: `swarm title set to "${title}"` }
					}

					if (action === "kill") {
						const name = asString(args.name)
						if (!name) return { content: "kill needs a `name`." }
						const prefix = normalizeName(name).replace(/-\d+$/, "")
						const targets = Object.entries(roster.members).filter(
							([candidate, member]) => candidate !== COORDINATOR && !member.killed && candidate.replace(/-\d+$/, "") === prefix,
						)
						if (!targets.length) return { content: `no live worker matches "${name}"` }
						const killed: string[] = []
						for (const [candidate, member] of targets) {
							// A worker may only kill what it added; the coordinator may kill anything.
							if (me !== COORDINATOR && member.added_by && member.added_by !== me) continue
							try {
								await ctx.session.remove({ sessionID: member.session_id })
							} catch (error) {
								board.log(`kill-error ${candidate} ${describe(error)}`)
							}
							board.updateMember(candidate, (m) => {
								m.killed = true
								m.wait_since = 0
							})
							killed.push(candidate)
						}
						broadcast()
						return { content: killed.length ? `killed ${killed.join(", ")}` : `nothing killed: those workers belong to another member` }
					}

					if (action === "model") {
						const name = asString(args.name) ?? me
						const member = roster.members[name]
						if (!member) return { content: `no member named ${name}` }
						const want = asString(args.model) ?? roster.members[me]?.model
						if (!want) return { content: "model needs a `model` (provider/model) unless the caller has one pinned." }
						const ref = parseModelRef(want)
						if (!ref) return { content: `"${want}" is not provider/model` }
						try {
							await ctx.session.switchModel({ sessionID: member.session_id, model: ref })
						} catch (error) {
							return { content: `could not switch ${name} to ${want}: ${describe(error)}` }
						}
						board.updateMember(name, (m) => {
							m.model = want
						})
						broadcast()
						return { content: `${name} now runs on ${want} (conversation kept)` }
					}

					if (action === "channel") {
						const result = channelOp(me, asString(args.op) ?? "list", args)
						broadcast()
						return { content: result }
					}

					if (action === "add") return { content: await addWorker(me, args) }

					return { content: USAGE }
				},
			})
		})

		/** Channel ops, split out to keep the tool body readable. */
		const channelOp = (me: string, op: string, args: SwarmInput): string => {
			const name = (asString(args.channel) ?? "").replace(/^#/, "")
			const roster = board.roster()
			const channels = roster.channels ?? (roster.channels = {})

			if (op === "list") {
				const entries = Object.entries(channels)
				if (!entries.length) return "No channels. The board is one channel (main)."
				return entries
					.map(([channel, info]) => {
						const subscribers = Object.entries(roster.members)
							.filter(([, member]) => member.channels.includes(channel))
							.map(([member]) => member)
						return `- #${channel}${info.topic ? ` — ${info.topic}` : ""}${info.archived ? " (archived)" : ""} · subscribers: ${subscribers.join(", ") || "none"}`
					})
					.join("\n")
			}

			if (op === "create") {
				if (!name) return "channel create needs a `channel` name."
				channels[name] = { topic: asString(args.topic) ?? "", archived: false, created: new Date().toISOString() }
				board.writeRoster(roster)
				return `created #${name}`
			}

			if (op === "archive") {
				if (!channels[name]) return `no channel named ${name}`
				channels[name] = { ...channels[name], archived: true }
				board.writeRoster(roster)
				return `archived #${name}`
			}

			const target = asString(args.target) ?? me
			const member = roster.members[target]
			if (!member) return `no member named ${target}`
			if (me !== COORDINATOR && target !== me && member.added_by !== me) return `only the coordinator can move ${target}`
			if (op === "subscribe") {
				if (name && !member.channels.includes(name)) member.channels.push(name)
			} else if (op === "unsubscribe") {
				member.channels = member.channels.filter((channel) => channel !== name)
			} else {
				return `unknown channel op "${op}"`
			}
			board.writeRoster(roster)
			return `${target} ${op}d ${name ? `#${name}` : "channels"}`
		}

		/* ---------------------------------------------------------------- rpc */

		// The TUI half reads through this: one snapshot for recovery, one stop
		// for a wedged swarm. Emits are best-effort — a terminal that is not
		// attached must never make the board fail.
		const registration = await ctx.rpc.register(Swarm, {
			listSwarm: async () => ({ snapshot: snapshot() }),
			stopSwarm: async () => {
				const names = await stopSwarm(board.roster().members[COORDINATOR]?.session_id ?? "rpc")
				return { killed: names.length, names }
			},
		})

		emitState = async (value) => {
			await registration.events.emit("state", value as never)
		}
		emitPost = async (value) => {
			await registration.events.emit("posting", value as never)
		}
		// A swarm may already exist when the server (re)loads.
		void emitState(snapshot()).catch(() => undefined)

		/* ------------------------------------------------------------ command */

		await ctx.command.transform((editor) => {
			editor.add({
				name: "swarm",
				description: "run a swarm of agents on one task over a shared board [board|stop]",
				async execute(invocation) {
					const sessionID = String(invocation.sessionID)
					const args = (invocation.prompt?.text ?? "").trim()

					if (/^board$/i.test(args)) {
						const roster = board.roster()
						const messages = board.since(COORDINATOR, 0, "*").slice(-40)
						await ctx.session.synthetic({
							sessionID,
							text: [
								`Swarm: ${roster.title || "(untitled)"} · ${Object.keys(roster.members).length} members · head #${board.head()}`,
								messages.length ? formatMessages(messages) : "board is empty",
							].join("\n\n"),
							description: "Swarm board",
							metadata: { source: "swarm" },
						})
						return
					}

					if (/^stop$/i.test(args)) {
						const killed = await stopSwarm(sessionID)
						await ctx.session.synthetic({
							sessionID,
							text: killed.length ? `killed ${killed.join(", ")}` : "no live workers to kill",
							description: "Swarm stopped",
							metadata: { source: "swarm" },
						})
						return
					}

					if (!args) {
						await ctx.session.synthetic({ sessionID, text: USAGE, description: "Swarm usage", metadata: { source: "swarm" } })
						return
					}

					await startSwarm(sessionID, args, { text: args })
				},
			})
		})

		/* ------------------------------------------------------------- events */

		const controller = new AbortController()
		void (async () => {
			for await (const event of ctx.event.subscribe({
				signal: controller.signal,
				types: ["session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.deleted"],
			})) {
				const data = (event as { data?: Record<string, unknown> }).data ?? {}
				const sessionID = asString(data.sessionID)
				if (!sessionID) continue
				const name = memberOf(sessionID)

				if ((event as { type?: string }).type === "session.execution.started") {
					busy.add(sessionID)
					if (name) board.unpark(name)
					continue
				}

				busy.delete(sessionID)
				if (!name) continue

				if ((event as { type?: string }).type === "session.deleted") {
					board.updateMember(name, (member) => {
						member.killed = true
					})
					continue
				}

				// A turn ended. Park the member at its cursor and give the board a
				// chance to hand it (or anyone it was blocking) the next thing.
				board.updateMember(name, (member) => {
					if (member.killed) return
					member.wait_since = Date.now()
					member.wake_mode = member.wake_mode ?? "mentions"
				})
				broadcast()
				void pump(name).catch((error) => board.log(`pump-error ${describe(error)}`))
			}
		})().catch((error) => board.log(`event-loop-stopped ${describe(error)}`))

		return async () => {
			controller.abort()
			busy.clear()
			recentWakes.clear()
			memberBySession.clear()
		}
	},
})

function describe(error: unknown): string {
	if (error instanceof Error) return error.message
	return String(error)
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Pure helpers, exposed for tests. The board mechanics are worth testing without
 * a server: mentions, visibility, cursors and name validation are where a swarm
 * silently goes wrong.
 */
export const internals = {
	resolveConfig,
	clampConfig,
	parseModelRef,
	coordinatorPlaybook,
	workerGuide,
	wakeText,
	statusText,
	checkName,
	normalizeName,
	channelsOf,
	formatMessages,
	BROADCAST,
}
