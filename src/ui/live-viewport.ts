import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
	Key,
	matchesKey,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	formatElapsed,
	formatTokenCount,
	type LiveRunSnapshot,
} from "../runtime/live-stream.js";
import type { RunSummary, SubagentService } from "../service.js";

/** Mirror of `@vegardx/pi-dock`'s `DockViewportHostContext` (zero runtime coupling). */
export interface LiveViewportHost {
	readonly viewId: string;
	requestRender(): void;
	switchTo(viewId: string): void;
	popView(): void;
	notify(message: string, type?: "info" | "warning" | "error"): void;
}

/** Mirror of `@vegardx/pi-dock`'s `DockViewport`. */
export interface LiveSubagentViewport {
	renderBody(width: number, height: number, theme: Theme): string[];
	renderHint(width: number, theme: Theme): string;
	handleInput(data: string): boolean;
	dispose(): void;
}

export interface SubagentViewportActions {
	readonly steer: (text: string) => Promise<void>;
	readonly stop: () => Promise<void>;
	readonly resumeWithHandoff: (message: string) => Promise<void>;
	readonly exportHandoff: () => Promise<string>;
	readonly readHandoffDiff: () => Promise<string>;
	readonly releaseWorkspace: () => Promise<void>;
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

function wrapText(text: string, width: number): string[] {
	const max = Math.max(12, width);
	const out: string[] = [];
	for (const paragraph of text.split("\n")) {
		if (paragraph.length === 0) {
			out.push("");
			continue;
		}
		let rest = paragraph;
		while (rest.length > max) {
			let split = rest.lastIndexOf(" ", max);
			if (split <= 0) split = max;
			out.push(rest.slice(0, split));
			rest = rest.slice(split).trimStart();
		}
		out.push(rest);
	}
	return out;
}

function statusBadgeColor(status: RunSummary["status"]): ThemeColor {
	switch (status) {
		case "active":
		case "queued":
		case "stopping":
			return "accent";
		case "completed":
			return "success";
		case "interrupted":
		case "cancelled":
			return "warning";
		default:
			return "error";
	}
}

export function createSubagentLiveViewport(options: {
	readonly runId: string;
	readonly service: SubagentService;
	readonly host: LiveViewportHost;
	readonly actions: SubagentViewportActions;
}): LiveSubagentViewport {
	const { runId, service, host, actions } = options;
	let summary: RunSummary | undefined;
	let modelLabel = "";
	let finalOutput: string | undefined;
	let hasHandoff = false;
	let live: LiveRunSnapshot | undefined = service.getLiveState(runId);

	let scrollOffset = 0;
	let autoFollow = true;
	let lastMaxScroll = 0;

	let inputMode: "none" | "steer" | "resume" = "none";
	let inputBuffer = "";
	let showingDiff = false;
	let diffLines: string[] | undefined;
	let loadingDiff = false;

	async function refreshSummary(): Promise<void> {
		try {
			const detail = await service.inspectRun(runId);
			summary = detail.summary;
			if (detail.plan?.model) {
				const m = detail.plan.model;
				modelLabel = `${m.id}${m.thinking && m.thinking !== "off" ? ` (${m.thinking})` : ""}`;
			}
			hasHandoff = Boolean(detail.result?.handoff);
			if (detail.result?.result.output && !finalOutput) {
				try {
					const artifact = await service
						.forOwner({ id: detail.summary.ownerId })
						.exportArtifact(runId, detail.result.result.output);
					finalOutput = artifact.content.toString("utf8");
				} catch {
					// Output artifact may not be written yet; live entries cover it.
				}
			}
			host.requestRender();
		} catch {
			// Run may be settling or pruned.
		}
	}

	void refreshSummary();
	const unsubStatus = service.subscribe((obs) => {
		if (obs.runId !== runId) return;
		void refreshSummary();
	});
	const unsubLive = service.subscribeLive((snapshot) => {
		if (snapshot.runId !== runId) return;
		live = snapshot;
		host.requestRender();
	});

	function isRunning(): boolean {
		const st = summary?.status;
		return st === "active" || st === "queued" || st === "stopping";
	}

	function buildTranscriptLines(width: number, theme: Theme): string[] {
		if (showingDiff) {
			if (loadingDiff)
				return [theme.fg("dim", "Loading verified handoff diff…")];
			if (!diffLines || diffLines.length === 0) {
				return [theme.fg("dim", "(empty diff)")];
			}
			return diffLines.map((line) => {
				if (line.startsWith("+") && !line.startsWith("+++")) {
					return truncateToWidth(theme.fg("success", line), width);
				}
				if (line.startsWith("-") && !line.startsWith("---")) {
					return truncateToWidth(theme.fg("error", line), width);
				}
				if (line.startsWith("@@") || line.startsWith("diff --git")) {
					return truncateToWidth(theme.fg("accent", line), width);
				}
				return truncateToWidth(theme.fg("dim", line), width);
			});
		}

		const lines: string[] = [];
		const spinnerFrame =
			SPINNER[Math.floor(Date.now() / 120) % SPINNER.length] ?? "⠋";
		const entries = live?.entries ?? [];

		if (entries.length === 0) {
			if (finalOutput) {
				for (const line of wrapText(finalOutput, width - 2)) {
					lines.push(truncateToWidth(theme.fg("text", line), width));
				}
				return lines;
			}
			const activity = live?.currentActivity ?? "Starting Gondolin VM…";
			lines.push(
				truncateToWidth(
					`${theme.fg("accent", spinnerFrame)} ${theme.fg("muted", activity)}`,
					width,
				),
			);
			return lines;
		}

		for (const entry of entries) {
			if (entry.kind === "assistant") {
				for (const line of wrapText(entry.text, width - 2)) {
					lines.push(truncateToWidth(theme.fg("text", line), width));
				}
				lines.push("");
			} else if (entry.kind === "tool") {
				const icon =
					entry.status === "running"
						? theme.fg("accent", spinnerFrame)
						: entry.status === "done"
							? theme.fg("success", "✓")
							: theme.fg("error", "✗");
				const dur =
					entry.status === "running"
						? formatElapsed(Date.now() - entry.startedAt)
						: entry.durationMs !== undefined
							? formatElapsed(entry.durationMs)
							: "";
				const durPart = dur ? ` ${theme.fg("dim", `(${dur})`)}` : "";
				lines.push(
					truncateToWidth(
						`${icon} ${theme.fg("muted", entry.summary)}${durPart}`,
						width,
					),
				);
				if (entry.outputTail && entry.status !== "done") {
					const tailLines = entry.outputTail.split("\n").slice(-3);
					for (const tail of tailLines) {
						lines.push(truncateToWidth(`  ${theme.fg("dim", tail)}`, width));
					}
				}
			} else if (entry.kind === "note") {
				lines.push(truncateToWidth(theme.fg("warning", entry.text), width));
			}
		}

		if (isRunning() && live?.phase === "thinking") {
			lines.push(
				truncateToWidth(
					`${theme.fg("accent", spinnerFrame)} ${theme.fg("dim", "Thinking…")}`,
					width,
				),
			);
		}
		return lines;
	}

	function renderHeader(width: number, theme: Theme): string {
		const name = summary?.agentDisplayName ?? runId.slice(0, 12);
		const status = summary?.status ?? "active";
		const modelStr = modelLabel;
		const workspace = summary?.workspaceMode ?? "";
		const tokens =
			live && live.totalTokens > 0
				? `${formatTokenCount(live.totalTokens)} tokens`
				: "";
		const startedAt =
			live?.startedAt ??
			(summary?.createdAt ? Date.parse(summary.createdAt) : Date.now());
		const elapsed = formatElapsed(Date.now() - startedAt);
		const meta = [modelStr, workspace, tokens, elapsed]
			.filter(Boolean)
			.join(" · ");
		const left = `${theme.bold(theme.fg("text", name))}  ${theme.fg(statusBadgeColor(status), status)}`;
		const right = meta ? theme.fg("dim", meta) : "";
		if (!right) return truncateToWidth(left, width);
		const gap = Math.max(2, width - visibleWidth(left) - visibleWidth(right));
		return truncateToWidth(`${left}${" ".repeat(gap)}${right}`, width);
	}

	function renderInlineActionBar(width: number, theme: Theme): string {
		if (inputMode !== "none") {
			const promptLabel = inputMode === "steer" ? "steer" : "resume on handoff";
			return truncateToWidth(
				`${theme.fg("accent", `> ${promptLabel}: `)}${theme.fg("text", inputBuffer)}${theme.inverse(" ")}`,
				width,
			);
		}
		if (hasHandoff && !isRunning()) {
			const diffLabel = showingDiff ? "d transcript" : "d diff";
			return truncateToWidth(
				`${theme.fg("warning", "worktree handoff ready")}  ${theme.fg("dim", `${diffLabel} · e export patch · r resume · x release`)}`,
				width,
			);
		}
		if (isRunning()) {
			return truncateToWidth(
				theme.fg(
					"dim",
					`> press s to steer ${summary?.agentDisplayName ?? "agent"} · x stop`,
				),
				width,
			);
		}
		return truncateToWidth(
			theme.fg("dim", "completed · press ↓ to switch sessions · esc main"),
			width,
		);
	}

	return {
		dispose(): void {
			unsubStatus();
			unsubLive();
		},
		renderBody(width: number, height: number, theme: Theme): string[] {
			const header = renderHeader(width, theme);
			const divider = theme.fg("borderMuted", "─".repeat(width));
			const actionBar = renderInlineActionBar(width, theme);

			const contentHeight = Math.max(1, height - 4);
			const transcript = buildTranscriptLines(width, theme);
			const maxScroll = Math.max(0, transcript.length - contentHeight);
			lastMaxScroll = maxScroll;
			if (autoFollow) scrollOffset = maxScroll;
			else scrollOffset = Math.max(0, Math.min(scrollOffset, maxScroll));

			const visible = transcript.slice(
				scrollOffset,
				scrollOffset + contentHeight,
			);
			const out: string[] = [header, divider];
			for (let i = 0; i < contentHeight; i += 1) {
				out.push(truncateToWidth(visible[i] ?? "", width));
			}
			out.push(divider);
			out.push(actionBar);
			return out;
		},
		renderHint(width: number, theme: Theme): string {
			const scrollInfo =
				lastMaxScroll > 0
					? `${autoFollow ? "live" : `line ${scrollOffset + 1}/${lastMaxScroll + 1}`}`
					: "";
			const left =
				inputMode !== "none"
					? "enter send · esc cancel"
					: "j/k/PgUp/PgDn scroll · s steer · ↓ switch sessions · esc back";
			const right = scrollInfo ? theme.fg("dim", scrollInfo) : "";
			if (!right) return truncateToWidth(theme.fg("dim", left), width);
			const gap = Math.max(2, width - left.length - visibleWidth(right));
			return truncateToWidth(
				`${theme.fg("dim", left)}${" ".repeat(gap)}${right}`,
				width,
			);
		},
		handleInput(data: string): boolean {
			if (inputMode !== "none") {
				if (matchesKey(data, Key.escape)) {
					inputMode = "none";
					inputBuffer = "";
					return true;
				}
				if (matchesKey(data, Key.enter)) {
					const text = inputBuffer.trim();
					const mode = inputMode;
					inputMode = "none";
					inputBuffer = "";
					if (text) {
						const op =
							mode === "steer"
								? actions.steer(text)
								: actions.resumeWithHandoff(text);
						void op
							.then(() => {
								host.notify(
									mode === "steer" ? "Steer queued." : "Resuming on handoff.",
									"info",
								);
							})
							.catch((error) => {
								host.notify(
									error instanceof Error ? error.message : String(error),
									"error",
								);
							});
					}
					return true;
				}
				if (matchesKey(data, Key.backspace)) {
					inputBuffer = inputBuffer.slice(0, -1);
					return true;
				}
				if (data.length === 1 && data >= " " && data !== "\x7f") {
					inputBuffer += data;
					return true;
				}
				return true;
			}

			if (data === "k" || matchesKey(data, Key.up)) {
				autoFollow = false;
				scrollOffset = Math.max(0, scrollOffset - 1);
				return true;
			}
			if (data === "j") {
				scrollOffset = Math.min(lastMaxScroll, scrollOffset + 1);
				if (scrollOffset >= lastMaxScroll) autoFollow = true;
				return true;
			}
			if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.ctrl("u"))) {
				autoFollow = false;
				scrollOffset = Math.max(0, scrollOffset - 10);
				return true;
			}
			if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.ctrl("d"))) {
				scrollOffset = Math.min(lastMaxScroll, scrollOffset + 10);
				if (scrollOffset >= lastMaxScroll) autoFollow = true;
				return true;
			}
			if (data === "G") {
				autoFollow = true;
				scrollOffset = lastMaxScroll;
				return true;
			}
			if (data === "s" && isRunning()) {
				inputMode = "steer";
				inputBuffer = "";
				return true;
			}
			if (data === "x" && isRunning()) {
				void actions
					.stop()
					.then(() => host.notify("Stop requested.", "warning"))
					.catch((error) =>
						host.notify(
							error instanceof Error ? error.message : String(error),
							"error",
						),
					);
				return true;
			}
			if (hasHandoff && !isRunning()) {
				if (data === "d") {
					showingDiff = !showingDiff;
					scrollOffset = 0;
					autoFollow = false;
					if (showingDiff && !diffLines && !loadingDiff) {
						loadingDiff = true;
						void actions
							.readHandoffDiff()
							.then((patch) => {
								diffLines = patch.split("\n");
							})
							.catch((error) => {
								diffLines = [
									`Error loading diff: ${error instanceof Error ? error.message : String(error)}`,
								];
							})
							.finally(() => {
								loadingDiff = false;
								host.requestRender();
							});
					}
					return true;
				}
				if (data === "e") {
					void actions
						.exportHandoff()
						.then((target) => host.notify(`Exported ${target}.`, "info"))
						.catch((error) =>
							host.notify(
								error instanceof Error ? error.message : String(error),
								"error",
							),
						);
					return true;
				}
				if (data === "r") {
					inputMode = "resume";
					inputBuffer = "";
					return true;
				}
				if (data === "x") {
					void actions
						.releaseWorkspace()
						.then(() => {
							hasHandoff = false;
							showingDiff = false;
							host.notify("Worktree released.", "info");
							host.requestRender();
						})
						.catch((error) =>
							host.notify(
								error instanceof Error ? error.message : String(error),
								"error",
							),
						);
					return true;
				}
			}

			// Return false for ↓ (focus bottom switcher) and Esc (pop/return to main).
			return false;
		},
	};
}
