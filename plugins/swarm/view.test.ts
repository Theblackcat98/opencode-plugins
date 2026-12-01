/**
 * Tests for the swarm view model: the snapshot the server sends and the lines
 * the TUI draws from it. Pure functions, so no terminal and no server.
 */

import { describe, expect, test } from "bun:test"
import type { Roster, SwarmMessage } from "./board.js"
import {
	EMPTY_SNAPSHOT,
	addressedToCoordinator,
	ageOf,
	buildSnapshot,
	cardLines,
	feedLines,
	footerText,
	isSnapshot,
	memberLines,
	postDetail,
	summarize,
	truncate,
} from "./view.js"

const roster = (members: Record<string, Partial<Roster["members"][string]>>, title = "the parser rewrite"): Roster => ({
	title,
	created: new Date(0).toISOString(),
	swarm_id: "swarm-1",
	channels: {},
	members: Object.fromEntries(
		Object.entries(members).map(([name, partial]) => [
			name,
			{
				session_id: partial.session_id ?? `ses_${name}`,
				role: partial.role ?? "worker",
				wake_mode: "mentions" as const,
				wait_since: partial.wait_since ?? 0,
				last_read_seq: partial.last_read_seq ?? 0,
				killed: partial.killed ?? false,
				channels: partial.channels ?? [],
				...(partial.model ? { model: partial.model } : {}),
			},
		]),
	),
})

const post = (seq: number, agent: string, text: string, channel?: string): SwarmMessage => ({
	seq,
	agent,
	text,
	time: new Date(1_000 * seq).toISOString(),
	...(channel ? { channel } : {}),
})

describe("snapshot", () => {
	test("derives member state from the board and the busy set", () => {
		const built = buildSnapshot({
			roster: roster({
				coordinator: { role: "coordinator" },
				alpha: { last_read_seq: 2 },
				beta: { wait_since: 123 },
				gamma: { session_id: "ses_busy" },
				delta: { killed: true },
			}),
			posts: [post(1, "coordinator", "@alpha go"), post(2, "alpha", "done"), post(3, "beta", "idle")],
			busy: new Set(["ses_busy"]),
		})
		expect(built.head).toBe(3)
		expect(built.active).toBe(true)
		const states = Object.fromEntries(built.members.map((member) => [member.name, member.state]))
		expect(states).toEqual({ coordinator: "idle", alpha: "idle", beta: "waiting", delta: "killed", gamma: "working" })
		expect(built.members.find((member) => member.name === "alpha")?.unread).toBe(1)
		expect(built.members.find((member) => member.name === "gamma")?.model).toBe("inherit")
	})

	test("lists live members before killed ones", () => {
		const built = buildSnapshot({
			roster: roster({ zed: {}, amy: { killed: true }, bob: { wait_since: 5 } }),
			posts: [],
			busy: new Set(),
		})
		expect(built.members.map((member) => member.name)).toEqual(["bob", "zed", "amy"])
	})

	test("an empty board is inactive and carries no members", () => {
		const built = buildSnapshot({ roster: { ...roster({}), swarm_id: "", members: {} }, posts: [], busy: new Set() })
		expect(built.active).toBe(false)
		expect(built.head).toBe(0)
		expect(cardLines(built)).toEqual([])
		expect(footerText(built)).toBe("")
	})

	test("keeps only the newest posts, oldest first", () => {
		const posts = Array.from({ length: 60 }, (_unused, index) => post(index + 1, "a", `m${index + 1}`))
		const built = buildSnapshot({ roster: roster({ a: {} }), posts, busy: new Set(), limit: 10 })
		expect(built.posts.length).toBe(10)
		expect(built.posts[0]?.seq).toBe(51)
		expect(built.posts.at(-1)?.seq).toBe(60)
	})

	test("guards a malformed snapshot", () => {
		expect(isSnapshot(EMPTY_SNAPSHOT)).toBe(true)
		expect(isSnapshot({ ...EMPTY_SNAPSHOT, head: "3" })).toBe(false)
		expect(isSnapshot({ ...EMPTY_SNAPSHOT, members: [{ name: "a", state: "sleeping" }] })).toBe(false)
		expect(isSnapshot(null)).toBe(false)
	})
})

describe("card", () => {
	const snapshot = buildSnapshot({
		roster: roster({
			coordinator: { role: "coordinator" },
			parser: { wait_since: 1, last_read_seq: 4 },
			verifier: { last_read_seq: 4 },
			docs: { killed: true },
		}),
		posts: [post(1, "coordinator", "go"), post(2, "parser", "@coordinator one"), post(3, "parser", "two"), post(4, "docs", "three"), post(5, "coordinator", "end")],
		busy: new Set(),
	})

	test("summarizes counts and unread", () => {
		expect(summarize(snapshot)).toEqual({ total: 4, working: 0, waiting: 1, idle: 2, killed: 1, unread: 7 })
	})

	test("draws the head, title, counts and live members", () => {
		const lines = cardLines(snapshot, 34)
		expect(lines[0]).toBe("SWARM #5")
		expect(lines[1]).toBe("the parser rewrite")
		expect(lines[2]).toContain("4 members")
		expect(lines.join("\n")).toContain("parser")
		expect(lines.join("\n")).not.toContain("docs")
		expect(lines.every((line) => line.length <= 34)).toBe(true)
	})

	test("caps the card at eight lines", () => {
		const many = roster(Object.fromEntries(Array.from({ length: 12 }, (_unused, index) => [`w${index}`, {}])))
		const built = buildSnapshot({ roster: many, posts: [], busy: new Set() })
		expect(cardLines(built, 34).length).toBeLessThanOrEqual(8)
		expect(cardLines(built, 34).at(-1)).toContain("more")
	})

	test("footer is a single compact line", () => {
		expect(footerText(snapshot)).toBe("SWARM 4 1s 7u #5")
	})
})

describe("panes", () => {
	const snapshot = buildSnapshot({
		roster: roster({ coordinator: { role: "coordinator" }, parser: { last_read_seq: 1 } }),
		posts: [post(1, "coordinator", "@parser take the lexer", "parser"), post(2, "parser", "done\nwith a second line")],
		busy: new Set(),
	})

	test("marks the selected member row", () => {
		const lines = memberLines(snapshot, 1, 28)
		expect(lines[1]?.startsWith(">")).toBe(true)
		expect(lines[0]?.startsWith(" ")).toBe(true)
		expect(memberLines(buildSnapshot({ roster: roster({}), posts: [], busy: new Set() }), 0)).toEqual(["(no members)"])
	})

	test("feed shows channel tags and collapses newlines", () => {
		const lines = feedLines(snapshot, 80)
		expect(lines[0]).toContain("#1 coordinator #parser")
		expect(lines[1]).toContain("done with a second line")
		expect(lines.every((line) => !line.includes("\n"))).toBe(true)
	})

	test("feed says so when the board is empty", () => {
		expect(feedLines(buildSnapshot({ roster: roster({}), posts: [], busy: new Set() }))).toEqual(["(board is empty)"])
	})

	test("post detail wraps to the pane width", () => {
		const lines = postDetail({ seq: 2, agent: "parser", text: "one two three four five six seven", time: snapshot.posts[1]!.time }, 20)
		expect(lines[0]).toContain("#2 parser")
		expect(lines.slice(1).every((line) => line.length <= 20)).toBe(true)
		expect(postDetail(undefined)).toEqual([])
	})
})

describe("toasts", () => {
	test("a worker naming the coordinator or everyone deserves one", () => {
		expect(addressedToCoordinator({ seq: 1, agent: "parser", text: "@coordinator done", time: "" })).toBe(true)
		expect(addressedToCoordinator({ seq: 1, agent: "parser", text: "@all done", time: "" })).toBe(true)
		expect(addressedToCoordinator({ seq: 1, agent: "parser", text: "done, no @", time: "" })).toBe(false)
		expect(addressedToCoordinator({ seq: 1, agent: "coordinator", text: "@coordinator note", time: "" })).toBe(false)
		expect(addressedToCoordinator({ seq: 1, agent: "parser", text: "mail x@coordinator.example", time: "" })).toBe(false)
	})
})

describe("formatting", () => {
	test("ages are coarse", () => {
		const now = Date.parse("2026-01-01T00:00:00.000Z")
		expect(ageOf("2026-01-01T00:00:00.000Z", now)).toBe("0s")
		expect(ageOf("2025-12-31T23:59:30.000Z", now)).toBe("30s")
		expect(ageOf("2025-12-31T23:40:00.000Z", now)).toBe("20m")
		expect(ageOf("2025-12-31T20:00:00.000Z", now)).toBe("4h")
		expect(ageOf("2025-12-25T00:00:00.000Z", now)).toBe("7d")
		expect(ageOf("not a date", now)).toBe("?")
	})

	test("truncate collapses whitespace and ellipsizes", () => {
		expect(truncate("a   b\nc", 20)).toBe("a b c")
		expect(truncate("abcdef", 4)).toBe("abc…")
		expect(truncate("abc", 0)).toBe("")
	})
})
