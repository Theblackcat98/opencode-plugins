/**
 * Swarm board: the shared state of one swarm, on disk.
 *
 * Two files, both append-or-replace and both human readable:
 *
 *   board.jsonl    one message per line: {"seq","agent","text","time","channel"?}
 *   members.json   the roster: title, channels, and one entry per member with
 *                  its own session, model, wake mode and read cursor
 *
 * Field names follow Antigravity's `members.json` on purpose, so a board written
 * by that tool stays readable here and a board written here is legible without
 * this code. `board.jsonl` is the source of truth; the roster is a cache of it
 * plus the state (sessions, cursors) that no message carries.
 *
 * Everything under `swap` is deliberate: the file is small, the critical section
 * is "read the last line, append one line", and a lost update would mean two
 * agents thinking they own the same seq.
 */

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export type WakeMode = "mentions" | "all"
export type Role = "coordinator" | "worker"

export interface SwarmMessage {
	seq: number
	agent: string
	text: string
	time: string
	channel?: string
}

export interface ChannelInfo {
	topic: string
	archived: boolean
	created: string
}

export interface Member {
	session_id: string
	model?: string
	role: Role
	wake_mode: WakeMode
	wait_since: number
	last_read_seq: number
	killed: boolean
	added_by?: string
	channels: string[]
	/** Local worktree directory when the member runs in its own checkout. */
	workdir?: string
}

export interface Roster {
	title: string
	created: string
	swarm_id: string
	channels: Record<string, ChannelInfo>
	members: Record<string, Member>
}

export const COORDINATOR = "coordinator"
export const BROADCAST = "all"
export const MAIN_CHANNEL = "main"

/** A message as it appears on a line of `board.jsonl`. */
export function isMessage(value: unknown): value is SwarmMessage {
	if (!value || typeof value !== "object") return false
	const m = value as Record<string, unknown>
	return (
		typeof m.seq === "number" &&
		Number.isFinite(m.seq) &&
		typeof m.agent === "string" &&
		typeof m.text === "string" &&
		typeof m.time === "string" &&
		(m.channel === undefined || typeof m.channel === "string")
	)
}

/** Rehydration guard for the roster file. Unknown members are dropped, not trusted. */
export function isRoster(value: unknown): value is Roster {
	if (!value || typeof value !== "object") return false
	const r = value as Record<string, unknown>
	if (typeof r.title !== "string") return false
	if (typeof r.members !== "object" || r.members === null) return false
	for (const member of Object.values(r.members as Record<string, unknown>)) {
		if (!member || typeof member !== "object") return false
		const m = member as Record<string, unknown>
		if (typeof m.session_id !== "string" || !m.session_id) return false
		if (m.role !== "coordinator" && m.role !== "worker") return false
		if (typeof m.last_read_seq !== "number") return false
	}
	return true
}

/** Worker names: lowercase, short, no spaces, no reserved words. */
export function normalizeName(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32)
}

export type NameCheck = { ok: true; name: string } | { ok: false; error: string }

export function checkName(raw: string, roster: Roster, self?: string): NameCheck {
	const name = normalizeName(raw)
	if (!name) return { ok: false, error: "a worker needs a name" }
	if (name === BROADCAST) return { ok: false, error: `"${BROADCAST}" is reserved for broadcasts` }
	if (name === COORDINATOR) return { ok: false, error: `"${COORDINATOR}" is reserved for the coordinator` }
	if (name !== self) {
		const existing = roster.members[name]
		if (existing && !existing.killed) return { ok: false, error: `a live member named ${name} already exists` }
	}
	return { ok: true, name }
}

/**
 * `@name` at a word start. Mirrors Antigravity's `board.Mentions`: the `@` must
 * not be glued to a preceding word character, so an email address is not a
 * mention, and the name is [a-z0-9_-].
 */
export function mentionsIn(text: string): Set<string> {
	const found = new Set<string>()
	if (!text) return found
	for (const match of text.matchAll(/(^|[^\w@])@([a-z0-9][a-z0-9_-]*)/gi)) {
		const name = match[2]
		if (name) found.add(name.toLowerCase())
	}
	return found
}

/**
 * Does this message call on `name`?
 *
 * `@all` reaches everyone. A bare `@parser` reaches `parser` and every numbered
 * copy `parser-1..parser-n`; `@parser-2` reaches only that copy — addressing one
 * sibling must not wake the rest, or a group of k agents costs k turns per
 * handoff.
 */
export function callsOn(text: string, name: string): boolean {
	const set = mentionsIn(text)
	if (set.has(BROADCAST)) return true
	if (set.has(name)) return true
	const prefix = name.replace(/-\d+$/, "")
	return prefix !== name && set.has(prefix)
}

/** Channels a member can see. The coordinator and `*` subscriptions see everything. */
export function channelsOf(roster: Roster, name: string | undefined): string[] {
	if (!name) return [MAIN_CHANNEL]
	const member = roster.members[name]
	if (!member) return [MAIN_CHANNEL]
	if (member.role === COORDINATOR) return ["*"]
	if (!member.channels?.length) return [MAIN_CHANNEL]
	return [MAIN_CHANNEL, ...member.channels]
}

/** Is `message` visible to `viewer`, either in one named channel or in its own view? */
export function inChannel(roster: Roster, viewer: string | undefined, channel: string | undefined, message: SwarmMessage): boolean {
	const mine = channelsOf(roster, viewer)
	if (channel === "*") return true
	const actual = message.channel ?? MAIN_CHANNEL
	if (channel) return actual === channel && (mine.includes("*") || mine.includes(channel))
	return mine.includes("*") || mine.includes(actual)
}

/**
 * Does `message` concern `name` enough to wake it?
 *
 * `mentions` (the default while parked on an answer): only an explicit address.
 * `all` (while hunting for work): everything visible.
 * Unaddressed posts are never a wakeup on their own — they are read the next
 * time something else wakes the member, which is what keeps a quiet swarm quiet.
 */
export function concerns(roster: Roster, name: string, message: SwarmMessage, mode: WakeMode): boolean {
	if (message.agent === name) return false
	if (!inChannel(roster, name, undefined, message)) return false
	if (callsOn(message.text, name)) return true
	return mode === "all"
}

/** `#seq author: text`, newest last, the form a model reads best. */
export function formatMessages(messages: readonly SwarmMessage[]): string {
	return messages
		.map((m) => `#${m.seq} ${m.agent}${m.channel && m.channel !== MAIN_CHANNEL ? ` [#${m.channel}]` : ""} (${m.time}): ${m.text}`)
		.join("\n")
}

/** Coordinates quoted in a post: `#4` in prose means message 4. */
export function quotedSeqs(text: string): number[] {
	const out: number[] = []
	for (const match of text.matchAll(/(^|\s)#(\d{1,6})(?![\w-])/g)) {
		const n = Number(match[2])
		if (Number.isFinite(n) && n > 0) out.push(n)
	}
	return out
}

/**
 * One swarm per directory. The board is the only durable state: it survives the
 * plugin, the server and the CLI, which is the point of putting it on disk.
 * Relative paths resolve against the OpenCode location, never the process cwd.
 */
export class Board {
	readonly dir: string
	readonly messagesPath: string
	readonly rosterPath: string
	readonly anchorPath: string
	readonly logPath: string

	constructor(directory: string, boardDir = ".opencode/swarm") {
		this.dir = join(directory, boardDir)
		this.messagesPath = join(this.dir, "board.jsonl")
		this.rosterPath = join(this.dir, "members.json")
		this.anchorPath = join(this.dir, "swarm.json")
		this.logPath = join(this.dir, "plugin.log")
		mkdirSync(this.dir, { recursive: true })
		if (!existsSync(this.messagesPath)) writeFileSync(this.messagesPath, "")
		if (!existsSync(this.rosterPath)) this.writeRoster(emptyRoster())
	}

	/* ---------------------------------------------------------------- files */

	posts(): SwarmMessage[] {
		return readPostsFile(this.messagesPath)
	}

	head(): number {
		const all = this.posts()
		const last = all[all.length - 1]
		return last ? last.seq : 0
	}

	roster(): Roster {
		return readRosterFile(this.rosterPath)
	}

	writeRoster(roster: Roster): void {
		const tmp = `${this.rosterPath}.${process.pid}.tmp`
		writeFileSync(tmp, JSON.stringify(roster, null, "\t"))
		renameSync(tmp, this.rosterPath)
	}

	/* --------------------------------------------------------------- writes */

	private lock<T>(fn: () => T): T {
		const lockPath = join(this.dir, ".lock")
		const deadline = Date.now() + 10_000
		for (;;) {
			try {
				closeSync(openSync(lockPath, "wx"))
				break
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
				if (Date.now() > deadline) {
					// A crashed writer left it behind; stealing it is safer than
					// refusing to write for the rest of the session.
					try {
						rmSync(lockPath)
					} catch {}
					continue
				}
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
			}
		}
		try {
			return fn()
		} finally {
			try {
				rmSync(lockPath)
			} catch {}
		}
	}

	post(agent: string, text: string, channel?: string): SwarmMessage {
		return this.lock(() => {
			const seq = this.head() + 1
			const message: SwarmMessage = { seq, agent, text, time: new Date().toISOString() }
			if (channel && channel !== MAIN_CHANNEL) message.channel = channel
			appendFileSync(this.messagesPath, `${JSON.stringify(message)}\n`)
			// The poster has certainly read its own message.
			const roster = this.roster()
			const member = roster.members[agent]
			if (member) {
				member.last_read_seq = Math.max(member.last_read_seq || 0, seq)
				this.writeRoster(roster)
			}
			return message
		})
	}

	updateMember(name: string, update: (member: Member) => void): void {
		this.lock(() => {
			const roster = this.roster()
			const member = roster.members[name]
			if (!member) return
			update(member)
			this.writeRoster(roster)
		})
	}

	/** Insert or replace a member under the lock (add), so two adds cannot lose one. */
	setMember(name: string, member: Member): void {
		this.lock(() => {
			const roster = this.roster()
			roster.members[name] = member
			this.writeRoster(roster)
		})
	}

	setTitle(title: string): void {
		this.lock(() => {
			const roster = this.roster()
			roster.title = title
			this.writeRoster(roster)
		})
	}

	markRead(name: string, seq: number): void {
		this.updateMember(name, (member) => {
			member.last_read_seq = Math.max(member.last_read_seq || 0, seq)
			if (member.wait_since && seq >= member.wait_since) member.wait_since = 0
		})
	}

	park(name: string, since: number, mode: WakeMode): void {
		this.updateMember(name, (member) => {
			member.wait_since = Date.now()
			member.wake_mode = mode
			member.last_read_seq = Math.max(member.last_read_seq || 0, since)
		})
	}

	unpark(name: string): void {
		this.updateMember(name, (member) => {
			member.wait_since = 0
		})
	}

	reset(coordinatorSessionID: string, title = ""): Roster {
		return this.lock(() => {
			writeFileSync(this.messagesPath, "")
			const roster: Roster = {
				title,
				created: new Date().toISOString(),
				swarm_id: crypto.randomUUID(),
				channels: {},
				members: {
					[COORDINATOR]: {
						session_id: coordinatorSessionID,
						role: COORDINATOR,
						wake_mode: "mentions",
						wait_since: 0,
						last_read_seq: 0,
						killed: false,
						channels: [],
					},
				},
			}
			this.writeRoster(roster)
			writeFileSync(this.anchorPath, JSON.stringify({ backend: "file", swarm_id: roster.swarm_id, dir: this.dir }, null, "\t"))
			return roster
		})
	}

	/* ---------------------------------------------------------------- reads */

	/** Messages after `cursor` that `viewer` may see, oldest first. */
	since(viewer: string | undefined, cursor: number, channel?: string): SwarmMessage[] {
		const roster = this.roster()
		return this.posts().filter((m) => m.seq > cursor && inChannel(roster, viewer, channel, m))
	}

	/** Messages after `cursor` that should wake `name`, oldest first. */
	wakeups(name: string, cursor: number, mode: WakeMode): SwarmMessage[] {
		const roster = this.roster()
		return this.posts().filter((m) => m.seq > cursor && concerns(roster, name, m, mode))
	}

	/** Total unread per member, for `status`. */
	unread(roster: Roster): Record<string, number> {
		const head = this.head()
		const out: Record<string, number> = {}
		for (const [name, member] of Object.entries(roster.members)) {
			out[name] = Math.max(0, head - (member.last_read_seq || 0))
		}
		return out
	}

	log(line: string): void {
		try {
			appendFileSync(this.logPath, `${new Date().toISOString()} ${line}\n`)
		} catch {
			// Logging must never break the swarm.
		}
	}

	/** Remove the whole board, files included. Used by `swarm_stop`. */
	destroy(): void {
		try {
			rmSync(this.dir, { recursive: true, force: true })
		} catch {}
	}
}

export function emptyRoster(): Roster {
	return { title: "", created: new Date().toISOString(), swarm_id: "", channels: {}, members: {} }
}

function readPostsFile(messagesPath: string): SwarmMessage[] {
	let raw = ""
	try {
		raw = readFileSync(messagesPath, "utf8")
	} catch {
		return []
	}
	const out: SwarmMessage[] = []
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue
		try {
			const parsed: unknown = JSON.parse(line)
			if (isMessage(parsed)) out.push(parsed)
		} catch {
			// A torn last line after a crash: skip it, keep the rest.
		}
	}
	return out
}

function readRosterFile(rosterPath: string): Roster {
	try {
		const parsed: unknown = JSON.parse(readFileSync(rosterPath, "utf8"))
		if (isRoster(parsed)) return parsed
	} catch {
		// Fall through to an empty roster rather than throw in an event handler.
	}
	return emptyRoster()
}

/**
 * Read a board without touching it.
 *
 * The TUI half uses this when the RPC path is unavailable (a terminal attached to
 * a server whose plugin RPC route is unreachable, or a plugin-version mismatch):
 * the board is the contract, so reading the files directly is the honest fallback
 * rather than showing an empty card. Returns undefined when no swarm exists.
 */
export function readBoard(directory: string, boardDir = ".opencode/swarm"): { roster: Roster; posts: SwarmMessage[] } | undefined {
	const dir = join(directory, boardDir)
	if (!existsSync(dir)) return undefined
	return { roster: readRosterFile(join(dir, "members.json")), posts: readPostsFile(join(dir, "board.jsonl")) }
}
