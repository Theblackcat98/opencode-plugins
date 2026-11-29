/**
 * View model for the swarm: turn the board into the few lines a terminal can
 * show, and do it without importing the SDK so both halves can share it.
 *
 * The server builds the snapshot (it is the only side that knows which sessions
 * are mid-turn); the TUI half formats it (it is the only side that knows how
 * wide the pane is). Everything here is pure, which is also what makes it
 * testable without a server or a terminal.
 */

import type { Roster, SwarmMessage } from "./board.js"

export type MemberState = "working" | "waiting" | "idle" | "killed"

export interface SwarmMemberView {
	readonly name: string
	readonly role: string
	readonly state: MemberState
	readonly model: string
	readonly unread: number
	readonly channels: readonly string[]
	readonly sessionID: string
}

export interface SwarmPostView {
	readonly seq: number
	readonly agent: string
	readonly text: string
	readonly time: string
	readonly channel?: string
}

export interface SwarmSnapshot {
	/** False when no swarm has been started in this location. */
	readonly active: boolean
	readonly title: string
	readonly swarmID: string
	readonly head: number
	readonly members: readonly SwarmMemberView[]
	readonly posts: readonly SwarmPostView[]
}

export const EMPTY_SNAPSHOT: SwarmSnapshot = {
	active: false,
	title: "",
	swarmID: "",
	head: 0,
	members: [],
	posts: [],
}

const STATES = new Set(["working", "waiting", "idle", "killed"])

export function isSnapshot(value: unknown): value is SwarmSnapshot {
	if (!value || typeof value !== "object") return false
	const record = value as Record<string, unknown>
	if (typeof record.active !== "boolean") return false
	if (typeof record.head !== "number") return false
	if (!Array.isArray(record.members) || !Array.isArray(record.posts)) return false
	for (const member of record.members) {
		if (!member || typeof member !== "object") return false
		const m = member as Record<string, unknown>
		if (typeof m.name !== "string" || typeof m.state !== "string" || !STATES.has(m.state)) return false
		if (typeof m.unread !== "number") return false
	}
	for (const post of record.posts) {
		if (!post || typeof post !== "object") return false
		const p = post as Record<string, unknown>
		if (typeof p.seq !== "number" || typeof p.agent !== "string" || typeof p.text !== "string") return false
	}
	return true
}

/** Member states for a snapshot; `busy` is the set of session IDs mid-turn. */
export function memberView(name: string, member: Roster["members"][string], busy: ReadonlySet<string>, head: number): SwarmMemberView {
	const state: MemberState = member.killed
		? "killed"
		: busy.has(member.session_id)
			? "working"
			: member.wait_since
				? "waiting"
				: "idle"
	return {
		name,
		role: member.role,
		state,
		model: member.model || "inherit",
		unread: Math.max(0, head - (member.last_read_seq || 0)),
		channels: member.channels.length ? ["main", ...member.channels] : ["main"],
		sessionID: member.session_id,
	}
}

export function buildSnapshot(input: {
	readonly roster: Roster
	readonly posts: readonly SwarmMessage[]
	readonly busy: ReadonlySet<string>
	readonly limit?: number
}): SwarmSnapshot {
	const head = input.posts.length ? input.posts[input.posts.length - 1]!.seq : 0
	const members = Object.entries(input.roster.members)
		.map(([name, member]) => memberView(name, member, input.busy, head))
		.sort((left, right) => {
			const rank = (state: MemberState) => (state === "working" ? 0 : state === "waiting" ? 1 : state === "idle" ? 2 : 3)
			return rank(left.state) - rank(right.state) || left.name.localeCompare(right.name)
		})
	const limit = Math.max(1, Math.min(input.limit ?? 40, 200))
	return {
		active: Boolean(input.roster.swarm_id) || Object.keys(input.roster.members).length > 0,
		title: input.roster.title,
		swarmID: input.roster.swarm_id,
		head,
		members,
		posts: input.posts.slice(-limit).map((post) => ({
			seq: post.seq,
			agent: post.agent,
			text: post.text,
			time: post.time,
			...(post.channel ? { channel: post.channel } : {}),
		})),
	}
}

export interface SwarmSummary {
	readonly total: number
	readonly working: number
	readonly waiting: number
	readonly idle: number
	readonly killed: number
	readonly unread: number
}

export function summarize(snapshot: SwarmSnapshot): SwarmSummary {
	const count = (state: MemberState) => snapshot.members.filter((member) => member.state === state).length
	return {
		total: snapshot.members.length,
		working: count("working"),
		waiting: count("waiting"),
		idle: count("idle"),
		killed: count("killed"),
		// A killed member's cursor is frozen, so its "unread" would grow forever
		// and mean nothing. Only live members can be behind.
		unread: snapshot.members.filter((member) => member.state !== "killed").reduce((sum, member) => sum + member.unread, 0),
	}
}

/** Short label for a member state, fixed width so rows line up. */
export function stateLabel(state: MemberState): string {
	return state === "working" ? "work" : state === "waiting" ? "wait" : state === "idle" ? "idle" : "dead"
}

export function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim()
}

export function truncate(text: string, max: number): string {
	const line = oneLine(text)
	if (max <= 1) return ""
	return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

export function padRight(text: string, width: number): string {
	return text.length >= width ? text.slice(0, width) : text + " ".repeat(width - text.length)
}

/** `5s`, `3m`, `2h`, `4d` — coarse on purpose; a board is not a stopwatch. */
export function ageOf(time: string, now = Date.now()): string {
	const then = Date.parse(time)
	if (!Number.isFinite(then)) return "?"
	const seconds = Math.max(0, Math.round((now - then) / 1000))
	if (seconds < 60) return `${seconds}s`
	if (seconds < 3600) return `${Math.round(seconds / 60)}m`
	if (seconds < 86_400) return `${Math.round(seconds / 3600)}h`
	return `${Math.round(seconds / 86_400)}d`
}

/**
 * The sidebar card: a title, one counts line, then the members that matter.
 * Returns plain strings so the caller decides the colour of each line.
 */
export function cardLines(snapshot: SwarmSnapshot, width = 34): string[] {
	if (!snapshot.active) return []
	const summary = summarize(snapshot)
	const width0 = Math.max(12, width)
	const counts = [
		`${summary.total} member${summary.total === 1 ? "" : "s"}`,
		summary.working ? `${summary.working} working` : "",
		summary.waiting ? `${summary.waiting} waiting` : "",
		summary.unread ? `${summary.unread} unread` : "",
	]
		.filter(Boolean)
		.join(" · ")
	const lines = [`SWARM #${snapshot.head}`, truncate(snapshot.title || "(untitled)", width0 - 8), truncate(counts, width0)]
	const shown = snapshot.members.filter((member) => member.state !== "killed").slice(0, 4)
	for (const member of shown) {
		const tail = member.unread ? ` +${member.unread}` : ""
		const label = `${padRight(member.name, 10)} ${stateLabel(member.state)}${tail}`
		lines.push(truncate(label, width0))
	}
	const hidden = summary.total - summary.killed - shown.length
	if (hidden > 0) lines.push(`+${hidden} more`)
	return lines.slice(0, 8)
}

/** One line for the prompt footer: `SWARM 3·1w 2s #12`. */
export function footerText(snapshot: SwarmSnapshot): string {
	if (!snapshot.active) return ""
	const summary = summarize(snapshot)
	const parts = [`SWARM ${summary.total}`]
	if (summary.working) parts.push(`${summary.working}w`)
	if (summary.waiting) parts.push(`${summary.waiting}s`)
	if (summary.unread) parts.push(`${summary.unread}u`)
	parts.push(`#${snapshot.head}`)
	return parts.join(" ")
}

/** Roster pane, one row per member, with the selection marker. */
export function memberLines(snapshot: SwarmSnapshot, selected: number, width = 28): string[] {
	if (!snapshot.members.length) return ["(no members)"]
	return snapshot.members.map((member, index) => {
		const marker = index === selected ? ">" : " "
		const unread = member.unread ? ` +${member.unread}` : ""
		const model = member.model === "inherit" ? "" : ` ${truncate(member.model, 12)}`
		// The marker is padding, not prose: build the row from fixed-width parts so
		// an unselected row keeps its leading space.
		const row = `${marker} ${padRight(truncate(member.name, 11), 11)} ${stateLabel(member.state)}${unread}${model}`
		return row.length > width ? `${row.slice(0, width - 1)}…` : row
	})
}

/** Feed pane, oldest first, each post collapsed to one line. */
export function feedLines(snapshot: SwarmSnapshot, width = 60, limit = 30): string[] {
	if (!snapshot.posts.length) return ["(board is empty)"]
	const width0 = Math.max(20, width)
	const lines = snapshot.posts.slice(-limit).map((post) => {
		const channel = post.channel && post.channel !== "main" ? ` #${post.channel}` : ""
		const head = `#${post.seq} ${post.agent}${channel} ${ageOf(post.time)}`
		return truncate(`${head}: ${post.text}`, width0)
	})
	return lines
}

/** The post under the feed cursor, wrapped for a detail pane. */
export function postDetail(post: SwarmPostView | undefined, width = 60): string[] {
	if (!post) return []
	const width0 = Math.max(20, width)
	const out = [`#${post.seq} ${post.agent} · ${post.time}${post.channel ? ` · #${post.channel}` : ""}`]
	for (const line of post.text.split("\n")) {
		const words = line.split(/\s+/).filter(Boolean)
		let current = ""
		for (const word of words) {
			if (!current.length) current = word
			else if (current.length + 1 + word.length <= width0) current += ` ${word}`
			else {
				out.push(current)
				current = word
			}
		}
		if (current.length) out.push(current)
	}
	return out
}

/** Does a new post concern the coordinator (and so deserve a toast)? */
export function addressedToCoordinator(post: SwarmPostView, coordinator = "coordinator"): boolean {
	if (post.agent === coordinator) return false
	return new RegExp(`(^|[^\\w@])@(${coordinator}|all)\\b`, "i").test(post.text)
}
