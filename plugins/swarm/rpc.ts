/**
 * Shared RPC contract between the swarm server plugin and its TUI half.
 *
 * The server owns the board (it is the only side that knows which sessions are
 * mid-turn it is injecting into); the TUI renders it and offers `stopSwarm` as a
 * recovery path for a coordinator that stopped watching. RPC event subscriptions
 * are live-only, so `listSwarm` is the polling read a TUI that attaches late uses
 * to recover — a plain idempotent snapshot, safe for several terminals to poll.
 *
 * Verified against @opencode/plugin 2.4.2: `Rpc.define` requires both `methods`
 * and `events`, and event data must be a plain JSON object.
 */

import { Rpc } from "@opencode/plugin/rpc"
import type { SwarmSnapshot } from "./view.js"

const PostShape = {
	type: "object",
	properties: {
		seq: { type: "number", description: "Board sequence number" },
		agent: { type: "string", description: "Who posted it" },
		text: { type: "string", description: "Message body" },
		time: { type: "string", description: "ISO timestamp" },
		channel: { type: "string", description: "Area channel, absent for main" },
	},
	required: ["seq", "agent", "text", "time"],
	additionalProperties: false,
} as const

const MemberShape = {
	type: "object",
	properties: {
		name: { type: "string", description: "Roster name" },
		role: { type: "string", description: "coordinator | worker" },
		state: { type: "string", description: "working | waiting | idle | killed" },
		model: { type: "string", description: "Pinned model, or inherit" },
		unread: { type: "number", description: "Messages after this member's cursor" },
		channels: { type: "array", items: { type: "string" }, description: "Channels it sees" },
		sessionID: { type: "string", description: "Session backing this member" },
	},
	required: ["name", "role", "state", "model", "unread", "channels", "sessionID"],
	additionalProperties: false,
} as const

const SnapshotShape = {
	type: "object",
	properties: {
		active: { type: "boolean", description: "Whether a swarm exists in this location" },
		title: { type: "string", description: "Swarm title" },
		swarmID: { type: "string", description: "Board identity" },
		head: { type: "number", description: "Newest sequence number on the board" },
		members: { type: "array", items: MemberShape, description: "Roster, live members first" },
		posts: { type: "array", items: PostShape, description: "Recent posts, oldest first" },
	},
	required: ["active", "title", "swarmID", "head", "members", "posts"],
	additionalProperties: false,
} as const

export const Swarm = Rpc.define({
	id: "swarm",
	methods: {
		/** Recovery path: the whole board, for a TUI that attached late or restarted. */
		listSwarm: {
			input: { type: "object", properties: {}, additionalProperties: true },
			output: {
				type: "object",
				properties: { snapshot: { type: "object" } },
				required: ["snapshot"],
				additionalProperties: false,
			},
		},
		/** Kill every worker. The TUI's stop key, and a recovery path for a wedged swarm. */
		stopSwarm: {
			input: { type: "object", properties: {}, additionalProperties: false },
			output: {
				type: "object",
				properties: {
					killed: { type: "number", description: "Workers killed" },
					names: { type: "array", items: { type: "string" }, description: "Names killed" },
				},
				required: ["killed", "names"],
				additionalProperties: false,
			},
		},
	},
	events: {
		/** Emitted after anything that changes the board or the roster. */
		state: { schema: SnapshotShape },
		/** Emitted for one new post, so a terminal can react without diffing. */
		posting: { schema: PostShape },
	},
})

export type { SwarmSnapshot } from "./view.js"
