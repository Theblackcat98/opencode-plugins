/**
 * Swarm TUI plugin (OpenCode V2)
 *
 * The server half owns the board and announces snapshots over RPC. This half
 * renders them: a sidebar card, a prompt-footer summary, and a fullscreen board
 * route with a roster pane and a feed pane. Toasts fire when a worker posts
 * something addressed to the coordinator.
 *
 * Recovery: RPC event subscriptions are live-only, so setup() also calls
 * listSwarm once — a TUI that attached after the swarm started still shows it.
 *
 * NOTE: this file calls no keymap API in setup(). `keymap.layer` reads a Solid
 * context (Keymap.Provider); setup() is not a component and has no such owner.
 * Layers are registered inside mounted components only.
 *
 * The layout is computed by `view.ts` (pure, shared with the server) and rendered
 * as plain lines, so the panes stay readable at any width and the formatting is
 * unit-tested without a terminal.
 */

import { watch } from "node:fs"
import { For, Show } from "solid-js"
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { readBoard } from "./board.js"
import { Swarm } from "./rpc.js"
import {
	EMPTY_SNAPSHOT,
	addressedToCoordinator,
	buildSnapshot,
	ageOf,
	cardLines,
	feedLines,
	footerText,
	isSnapshot,
	memberLines,
	postDetail,
	summarize,
	type SwarmSnapshot,
} from "./view.js"

const PANE = 30

export default Plugin.define({
	id: "swarm.tui",
	async setup(context) {
		const swarm = context.client.rpc(Swarm)
		const directory = context.location?.directory

		// Live board state. In memory: the server is the owner, and a restarted
		// TUI recovers with listSwarm rather than from disk.
		const [live, setLive] = context.storage.memory("board", {
			initial: { snapshot: EMPTY_SNAPSHOT as SwarmSnapshot },
		})
		// Cursor state for the board route. Kept in memory so it survives hot
		// reloads of the plugin but not the TUI itself.
		const [view, setView] = context.storage.memory("view", {
			initial: { member: 0, post: 0 },
		})

		const sameDirectory = (event: { location?: { directory?: string } }): boolean => {
			const eventDirectory = event.location?.directory
			return !directory || !eventDirectory || eventDirectory === directory
		}

		const adopt = (value: unknown): void => {
			if (!isSnapshot(value)) return
			setLive((draft) => {
				draft.snapshot = value
			})
		}

		const refresh = async (): Promise<void> => {
			// Primary: the server's view, which knows which members are mid-turn.
			try {
				const result = (await swarm.listSwarm({})) as { snapshot?: unknown; data?: { snapshot?: unknown } }
				const value = result?.snapshot ?? result?.data?.snapshot
				if (isSnapshot(value) && value.active) {
					adopt(value)
					return
				}
			} catch (error) {
				// The plugin RPC route can be unavailable (version skew between the
				// SDK the plugin was built against and the running server). The board
				// is the contract, so fall through to reading it.
				console.error(`[swarm.tui] listSwarm failed, reading the board directly:`, error)
			}
			refreshLocal()
		}

		/** Read the board files this TUI is attached to. No RPC, no server. */
		const refreshLocal = (): void => {
			if (!directory) return
			try {
				const read = readBoard(directory)
				if (!read) return
				adopt(buildSnapshot({ roster: read.roster, posts: read.posts, busy: new Set<string>(), limit: 40 }))
			} catch (error) {
				console.error(`[swarm.tui] could not read the board files:`, error)
			}
		}

		const unsubscribes: Array<() => void> = [
			swarm.events.on("state", (event) => {
				if (!sameDirectory(event)) return
				adopt(event.data)
			}),
			swarm.events.on("posting", (event) => {
				if (!sameDirectory(event)) return
				const post = event.data as { agent?: unknown; text?: unknown; seq?: unknown }
				if (typeof post.agent !== "string" || typeof post.text !== "string") return
				if (!addressedToCoordinator({ seq: Number(post.seq) || 0, agent: post.agent, text: post.text, time: "" })) return
				context.ui.toast.show({
					title: `swarm · ${post.agent}`,
					message: post.text.replace(/\s+/g, " ").slice(0, 120),
					variant: "info",
				})
			}),
			// Cheap freshness: the board also changes when a turn ends and nobody
			// posted (a member parks), which emits no board event of its own.
			context.data.on("session.execution.succeeded", () => void refresh()),
			context.data.on("session.execution.failed", () => void refresh()),
			context.data.on("session.execution.interrupted", () => void refresh()),
			// The board is a file on this machine: watch it so a terminal with a
			// dead RPC route still updates as workers post.
			...(directory
				? [
						(() => {
							const path = `${directory}/.opencode/swarm/board.jsonl`
							let timer: ReturnType<typeof setTimeout> | undefined
							try {
								const watcher = watch(path, () => {
									if (timer) clearTimeout(timer)
									timer = setTimeout(() => refreshLocal(), 200)
								})
								watcher.on("error", () => undefined)
								return () => {
									if (timer) clearTimeout(timer)
									watcher.close()
								}
							} catch {
								return () => undefined
							}
						})(),
					]
				: []),
		]

		void refresh()

		const stop = async (): Promise<void> => {
			const snapshot = live.snapshot
			const confirmed = await context.ui.dialog.confirm({
				title: "Stop swarm?",
				message: snapshot.title ? `Kill every worker in "${snapshot.title}"?` : "Kill every worker in this swarm?",
				label: { confirm: "Kill", cancel: "Cancel" },
			})
			if (!confirmed) return
			try {
				const result = (await swarm.stopSwarm({})) as { killed?: unknown; names?: unknown; data?: { killed?: unknown } }
				const killed = Number(result?.killed ?? result?.data?.killed ?? 0)
				context.ui.toast.show({
					title: "Swarm",
					message: killed ? `killed ${killed} worker${killed === 1 ? "" : "s"}` : "no live workers",
					variant: killed ? "info" : "warning",
				})
			} catch (error) {
				context.ui.toast.show({
					title: "Swarm",
					message: `could not stop the swarm: ${error instanceof Error ? error.message : String(error)}`,
					variant: "error",
				})
			}
			void refresh()
		}

		/* ------------------------------------------------------------ sidebar */

		const SwarmCard = () => {
			const ctx = usePlugin()
			const lines = () => cardLines(live.snapshot, 34)
			return (
				<Show when={live.snapshot.active}>
					<box flexDirection="column">
						<For each={lines()}>
							{(line: string, index) => (
								<text fg={index() === 0 ? ctx.theme.text.feedback.success.base : index() < 3 ? ctx.theme.text.base : ctx.theme.text.muted}>
									{line}
								</text>
							)}
						</For>
					</box>
				</Show>
			)
		}

		const SwarmDot = () => {
			const ctx = usePlugin()
			const text = () => footerText(live.snapshot)
			return (
				<Show when={text()}>
					<text fg={ctx.theme.text.muted}>{text()}</text>
				</Show>
			)
		}

		/* -------------------------------------------------------------- route */

		const SwarmBoard = () => {
			const ctx = usePlugin()

			const move = (delta: number): void => {
				const snapshot = live.snapshot
				if (!snapshot.members.length) return
				setView((draft) => {
					const next = draft.member + delta
					draft.member = Math.max(0, Math.min(next, snapshot.members.length - 1))
				})
			}

			const step = (delta: number): void => {
				const snapshot = live.snapshot
				if (!snapshot.posts.length) return
				setView((draft) => {
					const next = draft.post + delta
					draft.post = Math.max(0, Math.min(next, snapshot.posts.length - 1))
				})
			}

			ctx.keymap.layer(() => ({
				mode: "global",
				commands: [
					{ id: "swarm.board.down", title: "Next member", group: "Swarm", bind: "j", run: () => move(1) },
					{ id: "swarm.board.up", title: "Previous member", group: "Swarm", bind: "k", run: () => move(-1) },
					{ id: "swarm.board.newer", title: "Newer post", group: "Swarm", bind: "l", run: () => step(1) },
					{ id: "swarm.board.older", title: "Older post", group: "Swarm", bind: "h", run: () => step(-1) },
					{ id: "swarm.board.refresh", title: "Refresh board", group: "Swarm", bind: "r", palette: true, run: () => void refresh() },
					{ id: "swarm.board.stop", title: "Stop swarm", group: "Swarm", bind: "s", palette: true, run: () => void stop() },
					{ id: "swarm.board.back", title: "Back", group: "Swarm", bind: "escape", run: () => ctx.ui.router.navigate({ type: "home" }) },
				],
			}))

			const summary = () => summarize(live.snapshot)
			const selected = () => live.snapshot.members[Math.min(view.member, Math.max(0, live.snapshot.members.length - 1))]
			const currentPost = () => live.snapshot.posts[Math.min(view.post, Math.max(0, live.snapshot.posts.length - 1))]
			// One string: a <text> node renders strings, not nested <text> children.
			const hint = () => {
				const member = selected()
				const base = "j/k member · h/l post · r refresh · s stop · esc back"
				return member ? `${base} · ${member.name} · ${member.model}` : base
			}

			return (
				<box flexDirection="column">
					<text fg={ctx.theme.text.base}>
						SWARM {live.snapshot.title || "(untitled)"} · {summary().total} members · head #{live.snapshot.head}
					</text>
					<text fg={ctx.theme.text.muted}>
						{summary().working} working · {summary().waiting} waiting · {summary().idle} idle · {summary().unread} unread
					</text>
					<box flexDirection="row">
						<box flexDirection="column" width={PANE}>
							<text fg={ctx.theme.text.base}>ROSTER</text>
							<For each={memberLines(live.snapshot, view.member, PANE)}>{(line: string) => <text fg={ctx.theme.text.muted}>{line}</text>}</For>
						</box>
						<box flexDirection="column" flexGrow={1}>
							<text fg={ctx.theme.text.base}>FEED</text>
							<Show when={live.snapshot.posts.length} fallback={<text fg={ctx.theme.text.muted}>(board is empty)</text>}>
								<For each={feedLines(live.snapshot, 80, 24)}>{(line: string) => <text fg={ctx.theme.text.muted}>{line}</text>}</For>
							</Show>
						</box>
					</box>
					<Show when={currentPost()}>
						{(post: () => ReturnType<typeof currentPost>) => (
							<box flexDirection="column">
								<text fg={ctx.theme.text.base}>POST</text>
								<For each={postDetail(post(), 90)}>{(line: string) => <text fg={ctx.theme.text.muted}>{line}</text>}</For>
							</box>
						)}
					</Show>
					<text fg={ctx.theme.text.muted}>{hint()}</text>
				</box>
			)
		}

		/* ----------------------------------------------------------- commands */

		// Registered inside a mounted component: keymap.layer needs the Solid
		// owner that the always-mounted app slot provides.
		const SwarmCommands = () => {
			const ctx = usePlugin()
			ctx.keymap.layer(() => ({
				mode: "global",
				commands: [
					{
						id: "swarm.open",
						title: "Swarm: open board",
						group: "Swarm",
						palette: true,
						run: () => ctx.ui.router.navigate({ type: "plugin", name: "swarm" }),
					},
					{
						id: "swarm.stop",
						title: "Swarm: stop workers",
						group: "Swarm",
						palette: true,
						run: () => void stop(),
					},
					{
						id: "swarm.refresh",
						title: "Swarm: refresh board",
						group: "Swarm",
						palette: true,
						run: () => void refresh(),
					},
				],
			}))
			return null
		}

		const unregisterCard = context.ui.slot({ append: "sidebar.content", render: () => <SwarmCard /> })
		const unregisterDot = context.ui.slot({ append: "prompt.footer.status", render: () => <SwarmDot /> })
		const unregisterRoute = context.ui.router.register({ name: "swarm", render: () => <SwarmBoard /> })
		const unregisterCommands = context.ui.slot({ append: "app", render: () => <SwarmCommands /> })

		return () => {
			for (const off of unsubscribes) {
				try {
					off()
				} catch (error) {
					console.error(`[swarm.tui] unsubscribe failed:`, error)
				}
			}
			unregisterCard()
			unregisterDot()
			unregisterRoute()
			unregisterCommands()
		}
	},
})

/**
 * Pure helpers, exposed for tests. The formatting lives in `view.ts`; this is
 * the small amount of glue worth pinning down without a terminal.
 */
export const internals = { PANE, ageOf }
