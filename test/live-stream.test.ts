import type {
	EventBus,
	ExtensionContext,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
	formatElapsed,
	formatTokenCount,
	LiveRunTracker,
	summarizeToolCall,
} from "../src/runtime/live-stream.js";
import type { RunSummary, SubagentService } from "../src/service.js";
import {
	attachSubagentDockBridge,
	subagentViewId,
} from "../src/ui/dock-adapter.js";
import { createSubagentLiveViewport } from "../src/ui/live-viewport.js";

function plainTheme(): Theme {
	return {
		fg: (_c: string, text: string) => text,
		bg: (_c: string, text: string) => text,
		bold: (text: string) => text,
		inverse: (text: string) => text,
	} as unknown as Theme;
}

function testEventBus(): EventBus {
	const map = new Map<string, Set<(data: unknown) => void>>();
	return {
		emit(channel: string, data: unknown) {
			for (const fn of [...(map.get(channel) ?? [])]) fn(data);
		},
		on(channel: string, fn: (data: unknown) => void) {
			let set = map.get(channel);
			if (!set) {
				set = new Set();
				map.set(channel, set);
			}
			set.add(fn);
			return () => set?.delete(fn);
		},
	};
}

describe("LiveRunTracker", () => {
	it("tracks streaming assistant text, tool execution lifecycle, and token totals", () => {
		const tracker = new LiveRunTracker("run-1", "att-1", "Audit auth");
		expect(tracker.snapshot().currentActivity).toBe("Audit auth");

		tracker.applySessionEvent({ type: "turn_start" });
		expect(tracker.snapshot().turns).toBe(1);
		expect(tracker.snapshot().phase).toBe("thinking");

		tracker.applySessionEvent({
			type: "tool_execution_start",
			toolCallId: "tc-1",
			toolName: "bash",
			args: { command: "npm test" },
		});
		expect(tracker.snapshot().phase).toBe("tool");
		expect(tracker.snapshot().currentActivity).toBe("bash npm test");

		tracker.applySessionEvent({
			type: "tool_execution_end",
			toolCallId: "tc-1",
			isError: false,
			result: { content: [{ type: "text", text: "all green" }] },
		});
		const afterTool = tracker.snapshot();
		expect(afterTool.entries[0]?.kind).toBe("tool");
		if (afterTool.entries[0]?.kind === "tool") {
			expect(afterTool.entries[0].status).toBe("done");
		}

		tracker.applySessionEvent({
			type: "message_update",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "Found 2 issues in auth." }],
				usage: { totalTokens: 14_200 },
			},
		});
		const snap = tracker.snapshot();
		expect(snap.totalTokens).toBe(14_200);
		expect(snap.phase).toBe("responding");
		expect(snap.currentActivity).toBe("Found 2 issues in auth.");

		const done = tracker.markTerminal("done", "All checks passed", 15_000);
		expect(done.phase).toBe("done");
		expect(done.totalTokens).toBe(15_000);
	});

	it("formats elapsed times, token counts, and tool summaries cleanly", () => {
		expect(formatElapsed(18_000)).toBe("18s");
		expect(formatElapsed(13 * 60_000 + 34_000)).toBe("13m 34s");
		expect(formatTokenCount(850)).toBe("850");
		expect(formatTokenCount(233_700)).toBe("233.7k");
		expect(summarizeToolCall("read", { path: "src/auth.ts" })).toBe(
			"read src/auth.ts",
		);
	});
});

describe("Subagent live viewport & dock adapter", () => {
	const summary: RunSummary = {
		runId: "run-abc",
		attemptId: "att-1",
		ownerId: "pi-session:s1",
		agentName: "dynamic-1",
		agentDisplayName: "reviewer",
		goalPreview: "Check auth",
		status: "active",
		repositoryRoot: "/tmp",
		workspaceMode: "worktree",
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		pinned: false,
		controllable: true,
		retryable: false,
		resumable: false,
		retainedWorktree: false,
		requiresAttention: false,
		availableActions: ["steer", "stop"],
	};

	it("renders live stream, supports steer input, and switches to handoff diff when completed", async () => {
		const tracker = new LiveRunTracker("run-abc", "att-1", "Check auth");
		tracker.applySessionEvent({
			type: "tool_execution_start",
			toolCallId: "t1",
			toolName: "read",
			args: { path: "src/auth.ts" },
		});

		let currentSummary: RunSummary = summary;
		let hasHandoff = false;
		const statusListeners = new Set<
			(obs: { runId: string; status: string }) => void
		>();
		const liveListeners = new Set<
			(snap: ReturnType<LiveRunTracker["snapshot"]>) => void
		>();

		const service = {
			getLiveState: () => tracker.snapshot(),
			subscribe: (fn: (obs: { runId: string; status: string }) => void) => {
				statusListeners.add(fn);
				return () => statusListeners.delete(fn);
			},
			subscribeLive: (
				fn: (snap: ReturnType<LiveRunTracker["snapshot"]>) => void,
			) => {
				liveListeners.add(fn);
				return () => liveListeners.delete(fn);
			},
			inspectRun: async () => ({
				summary: currentSummary,
				plan: {
					model: {
						provider: "github-copilot",
						id: "gpt-6.2-sol",
						thinking: "high",
					},
				},
				attempts: [],
				...(hasHandoff
					? { result: { handoff: { handoffRef: "refs/test" }, result: {} } }
					: {}),
			}),
			forOwner: () => ({}),
		} as unknown as SubagentService;

		const steer = vi.fn(async () => {});
		const stop = vi.fn(async () => {});
		const readHandoffDiff = vi.fn(
			async () => "diff --git a/a.ts b/a.ts\n+fixed",
		);
		const requestRender = vi.fn();

		const viewport = createSubagentLiveViewport({
			runId: "run-abc",
			service,
			host: {
				viewId: subagentViewId("run-abc"),
				requestRender,
				switchTo: vi.fn(),
				popView: vi.fn(),
				notify: vi.fn(),
			},
			actions: {
				steer,
				stop,
				resumeWithHandoff: vi.fn(async () => {}),
				exportHandoff: vi.fn(async () => "/tmp/out.patch"),
				readHandoffDiff,
				releaseWorkspace: vi.fn(async () => {}),
			},
		});

		await Promise.resolve();
		const focusedLines = viewport.renderBody(90, 14, plainTheme(), {
			inputFocused: true,
		});
		expect(focusedLines).toHaveLength(14);
		expect(focusedLines.join("\n")).toContain("reviewer");
		expect(focusedLines.join("\n")).toContain("read");
		expect(focusedLines.join("\n")).toContain("src/auth.ts");
		// Input line renders cursor when focused and hides it when switcher is focused.
		const cursorTheme = {
			...plainTheme(),
			inverse: (text: string) => `<CURSOR>${text}</CURSOR>`,
		} as unknown as Theme;
		expect(
			viewport.renderBody(90, 14, cursorTheme, { inputFocused: true })[11],
		).toContain("<CURSOR>");
		expect(
			viewport.renderBody(90, 14, cursorTheme, { inputFocused: false })[11],
		).not.toContain("<CURSOR>");

		// Type directly in the input box without entering a special mode -> Enter calls steer().
		for (const ch of "focus on jwt") {
			expect(viewport.handleInput(ch)).toBe(true);
		}
		viewport.handleInput("\r");
		await Promise.resolve();
		expect(steer).toHaveBeenCalledWith("focus on jwt");

		// Transition to completed with handoff -> typing `/diff` + Enter loads verified diff.
		currentSummary = {
			...summary,
			status: "completed",
			retainedWorktree: true,
		};
		hasHandoff = true;
		for (const fn of statusListeners)
			fn({ runId: "run-abc", status: "completed" });
		await Promise.resolve();
		await Promise.resolve();

		for (const ch of "/diff") viewport.handleInput(ch);
		expect(viewport.handleInput("\r")).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(readHandoffDiff).toHaveBeenCalledTimes(1);
		expect(viewport.renderBody(90, 14, plainTheme()).join("\n")).toContain(
			"+fixed",
		);

		// ↓ is NOT consumed so pi-dock steps into the symmetric bottom session switcher.
		expect(viewport.handleInput("\x1b[B")).toBe(false);
		viewport.dispose();
	});

	it("registers with pi-dock over pi.events and shows only currently running runs", async () => {
		const events = testEventBus();
		let registeredProvider: { getItems: () => unknown[] } | undefined;
		events.on("pi-dock:v1:register-provider", (raw) => {
			const payload = raw as {
				provider: { getItems: () => unknown[] };
				onRegistered?: (dispose: () => void) => void;
			};
			registeredProvider = payload.provider;
			payload.onRegistered?.(() => {
				registeredProvider = undefined;
			});
		});

		const staleInterrupted: RunSummary = {
			...summary,
			runId: "run-ancient",
			ownerId: "pi-session:old",
			agentDisplayName: "stale-agent",
			status: "interrupted",
			createdAt: new Date(Date.now() - 845 * 3_600_000).toISOString(),
			updatedAt: new Date(Date.now() - 844 * 3_600_000).toISOString(),
		};
		const completedThisSession: RunSummary = {
			...summary,
			runId: "run-done",
			agentDisplayName: "finished-agent",
			status: "completed",
		};
		const tracker = new LiveRunTracker("run-abc", "att-1", "Inspect probe.go");
		const service = {
			listRuns: async () => ({
				runs: [summary, staleInterrupted, completedThisSession],
				total: 3,
			}),
			getLiveState: (id: string) =>
				id === "run-abc" ? tracker.snapshot() : undefined,
			subscribe: () => () => {},
			subscribeLive: () => () => {},
		} as unknown as SubagentService;

		let mounted = false;
		const dispose = attachSubagentDockBridge({
			events,
			service,
			ctx: { cwd: "/tmp" } as unknown as ExtensionContext,
			sessionOwnerId: "pi-session:s1",
			onDockPresenceChange: (value) => {
				mounted = value;
			},
		});

		await Promise.resolve();
		await Promise.resolve();
		expect(mounted).toBe(true);
		expect(registeredProvider).toBeDefined();
		const items = registeredProvider?.getItems() as Array<{
			id: string;
			name: string;
			summary: string;
			live: boolean;
		}>;
		expect(items).toHaveLength(1);
		expect(items[0]?.id).toBe("subagent:run-abc");
		expect(items[0]?.name).toBe("reviewer");
		expect(items[0]?.summary).toBe("Inspect probe.go");
		expect(items[0]?.live).toBe(true);

		dispose();
		expect(registeredProvider).toBeUndefined();
	});
});
