import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type {
	EventBus,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	formatElapsed,
	formatTokenCount,
	type LiveRunSnapshot,
} from "../runtime/live-stream.js";
import type { RunSummary, SubagentService } from "../service.js";
import {
	createSubagentLiveViewport,
	type LiveViewportHost,
} from "./live-viewport.js";

const DOCK_PROTOCOL_VERSION = 1 as const;
const DOCK_CHANNELS = {
	hostQuery: "pi-dock:v1:host-query",
	hostReady: "pi-dock:v1:host-ready",
	registerProvider: "pi-dock:v1:register-provider",
	notify: "pi-dock:v1:notify",
} as const;

export const SUBAGENT_VIEW_PREFIX = "subagent:" as const;

export function subagentViewId(runId: string): string {
	return `${SUBAGENT_VIEW_PREFIX}${runId}`;
}

export function parseSubagentViewId(viewId: string): string | undefined {
	return viewId.startsWith(SUBAGENT_VIEW_PREFIX)
		? viewId.slice(SUBAGENT_VIEW_PREFIX.length)
		: undefined;
}

export function isDockHostMounted(events: EventBus): boolean {
	let active = false;
	events.emit(DOCK_CHANNELS.hostQuery, {
		respond(info: { version?: number; active?: boolean }) {
			if (info?.version === DOCK_PROTOCOL_VERSION && info.active) {
				active = true;
			}
		},
	});
	return active;
}

type DockStatus = "active" | "waiting" | "done" | "failed" | "open" | "blocked";

function mapStatus(run: RunSummary): DockStatus {
	switch (run.status) {
		case "active":
		case "queued":
		case "stopping":
			return "active";
		case "completed":
			return run.retainedWorktree ? "waiting" : "done";
		case "interrupted":
		case "cleanup-blocked":
			return "waiting";
		default:
			return "failed";
	}
}

function isLiveRun(run: RunSummary): boolean {
	return (
		run.status === "active" ||
		run.status === "queued" ||
		run.status === "stopping" ||
		run.status === "interrupted" ||
		run.status === "cleanup-blocked"
	);
}

/**
 * Bridge `SubagentService` into `@vegardx/pi-dock` over `pi.events` with zero
 * hard package dependency. Automatically updates on status & live stream ticks.
 */
export function attachSubagentDockBridge(options: {
	readonly events: EventBus;
	readonly service: SubagentService;
	readonly ctx: ExtensionContext;
	readonly sessionOwnerId: string;
	readonly getTrackedRunIds: () => ReadonlySet<string>;
	readonly onDockPresenceChange: (mounted: boolean) => void;
}): () => void {
	const {
		events,
		service,
		ctx,
		sessionOwnerId,
		getTrackedRunIds,
		onDockPresenceChange,
	} = options;
	let cachedRuns: RunSummary[] = [];
	let hostDispose: (() => void) | undefined;
	let notifyTimer: ReturnType<typeof setTimeout> | undefined;
	let disposed = false;

	function emitNotify(immediate = false): void {
		if (disposed) return;
		if (immediate) {
			if (notifyTimer) {
				clearTimeout(notifyTimer);
				notifyTimer = undefined;
			}
			events.emit(DOCK_CHANNELS.notify, { providerId: "pi-subagent" });
			return;
		}
		if (notifyTimer) return;
		notifyTimer = setTimeout(() => {
			notifyTimer = undefined;
			if (!disposed) {
				events.emit(DOCK_CHANNELS.notify, { providerId: "pi-subagent" });
			}
		}, 200);
		notifyTimer.unref?.();
	}

	async function refreshRuns(): Promise<void> {
		if (disposed) return;
		try {
			const page = await service.listRuns({ limit: 50 });
			const tracked = getTrackedRunIds();
			// Keep all live runs from this session + recent terminal runs launched in
			// this session (or retained worktree handoffs) so switching back works.
			const relevant = page.runs.filter(
				(run) =>
					run.ownerId === sessionOwnerId ||
					tracked.has(run.runId) ||
					isLiveRun(run),
			);
			cachedRuns = relevant.slice(0, 12);
			emitNotify(true);
		} catch {
			// Ignore transient refresh failures.
		}
	}

	function buildItems() {
		return cachedRuns.map((run) => {
			const live: LiveRunSnapshot | undefined = service.getLiveState(run.runId);
			const startedAt = live?.startedAt ?? Date.parse(run.createdAt);
			const elapsed = formatElapsed(Date.now() - startedAt);
			const tokens =
				live && live.totalTokens > 0
					? ` · ↓ ${formatTokenCount(live.totalTokens)} tokens`
					: "";
			const summary =
				live?.currentActivity ??
				(run.retainedWorktree && run.status === "completed"
					? "Worktree handoff ready"
					: run.goalPreview || run.status);
			return {
				id: subagentViewId(run.runId),
				kind: "agent" as const,
				name: run.agentDisplayName,
				summary,
				status: mapStatus(run),
				metaRight: `${elapsed}${tokens}`,
				live: isLiveRun(run),
				canOpenView: true,
			};
		});
	}

	function openViewport(itemId: string, host: LiveViewportHost) {
		const runId = parseSubagentViewId(itemId);
		if (!runId) return undefined;
		const matched = cachedRuns.find((r) => r.runId === runId);
		const ownerId = matched?.ownerId ?? sessionOwnerId;
		const client = service.forOwner({ id: ownerId });

		return createSubagentLiveViewport({
			runId,
			service,
			host,
			actions: {
				async steer(text) {
					await client.steer(runId, { operationId: randomUUID(), text });
				},
				async stop() {
					await client.interrupt(runId);
				},
				async resumeWithHandoff(message) {
					await client.resume(runId, {
						continueFromHandoff: true,
						message,
					});
				},
				async readHandoffDiff() {
					const handoff = await client.exportHandoff(runId);
					return handoff.content.toString("utf8");
				},
				async exportHandoff() {
					const handoff = await client.exportHandoff(runId);
					const agentName = matched?.agentDisplayName ?? runId.slice(0, 8);
					const target = path.resolve(ctx.cwd, `${agentName}-handoff.patch`);
					await writeFile(target, handoff.content, { flag: "w" });
					return target;
				},
				async releaseWorkspace() {
					await client.release(runId);
					await refreshRuns();
				},
			},
		});
	}

	const provider = {
		id: "pi-subagent",
		label: "sessions",
		section: "sessions" as const,
		priority: 10,
		getItems: buildItems,
		openViewport,
	};

	function register(): void {
		if (disposed) return;
		hostDispose?.();
		hostDispose = undefined;
		events.emit(DOCK_CHANNELS.registerProvider, {
			version: DOCK_PROTOCOL_VERSION,
			provider,
			onRegistered(cleanup: () => void) {
				if (disposed) {
					cleanup();
					return;
				}
				hostDispose = cleanup;
				onDockPresenceChange(true);
			},
		});
		if (!hostDispose) {
			onDockPresenceChange(isDockHostMounted(events));
		}
	}

	register();
	const unsubReady = events.on(DOCK_CHANNELS.hostReady, () => {
		register();
		void refreshRuns();
	});
	const unsubStatus = service.subscribe(() => {
		void refreshRuns();
	});
	const unsubLive = service.subscribeLive(() => {
		emitNotify(false);
	});
	void refreshRuns();

	return () => {
		disposed = true;
		if (notifyTimer) clearTimeout(notifyTimer);
		unsubReady();
		unsubStatus();
		unsubLive();
		hostDispose?.();
		hostDispose = undefined;
	};
}
