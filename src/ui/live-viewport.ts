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

function statusColor(status: RunSummary["status"]): ThemeColor {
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

/**
 * Full-screen live subagent viewport designed as a visual twin of the main Pi
 * session: transcript above, direct-typing input box (`─── / > ▌ / ───`) with
 * matching accent borders, and the matching 1-line status bar right underneath.
 */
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
			if (loadingDiff) {
				return [theme.fg("dim", "Loading verified handoff diff…")];
			}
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

	function renderStatusLine(width: number, theme: Theme): string {
		const name = summary?.agentDisplayName ?? runId.slice(0, 12);
		const workspace = summary?.workspaceMode ?? "";
		const leftLabel = workspace ? `${name} (${workspace})` : name;
		const left = theme.fg("muted", leftLabel);

		const status = summary?.status ?? "active";
		const tokenCount = live?.totalTokens ?? summary?.usage?.totalTokens ?? 0;
		const tokensPart =
			tokenCount > 0 ? `${formatTokenCount(tokenCount)} tok` : "";
		const startedAt =
			live?.startedAt ??
			(summary?.createdAt ? Date.parse(summary.createdAt) : Date.now());
		const endedAt = isRunning()
			? Date.now()
			: (live?.updatedAt ??
				(summary?.updatedAt ? Date.parse(summary.updatedAt) : Date.now()));
		const elapsedPart = formatElapsed(Math.max(0, endedAt - startedAt));
		const handoffPart =
			hasHandoff && !isRunning()
				? showingDiff
					? "/diff transcript · /export · /release"
					: "/diff · /export · /release"
				: "";

		const segments: string[] = [];
		if (handoffPart) segments.push(theme.fg("warning", handoffPart));
		if (tokensPart) segments.push(theme.fg("muted", tokensPart));
		if (modelLabel) segments.push(theme.fg("muted", modelLabel));
		if (elapsedPart) segments.push(theme.fg("muted", elapsedPart));
		segments.push(theme.bold(theme.fg(statusColor(status), status)));

		const right = segments.join(theme.fg("muted", " | "));
		const gap = Math.max(2, width - visibleWidth(left) - visibleWidth(right));
		return truncateToWidth(`${left}${" ".repeat(gap)}${right}`, width);
	}

	function submitInput(): void {
		const text = inputBuffer.trim();
		inputBuffer = "";
		if (!text) return;

		if (text === "/stop" && isRunning()) {
			void actions
				.stop()
				.then(() => host.notify("Stop requested.", "warning"))
				.catch((error) =>
					host.notify(
						error instanceof Error ? error.message : String(error),
						"error",
					),
				);
			return;
		}
		if (text === "/diff" && hasHandoff && !isRunning()) {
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
			return;
		}
		if (text === "/export" && hasHandoff && !isRunning()) {
			void actions
				.exportHandoff()
				.then((target) => host.notify(`Exported ${target}.`, "info"))
				.catch((error) =>
					host.notify(
						error instanceof Error ? error.message : String(error),
						"error",
					),
				);
			return;
		}
		if (text === "/release" && hasHandoff && !isRunning()) {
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
			return;
		}

		const op = isRunning()
			? actions.steer(text)
			: actions.resumeWithHandoff(text);
		void op
			.then(() => {
				host.notify(
					isRunning() ? "Sent to subagent." : "Resumed subagent.",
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

	return {
		dispose(): void {
			unsubStatus();
			unsubLive();
		},
		renderBody(width: number, height: number, theme: Theme): string[] {
			// Match Pi's main prompt exactly: transcript above, then top border,
			// live input line, bottom border, and 1-line status bar.
			const border = theme.fg("borderAccent", "─".repeat(width));
			const inputLine = truncateToWidth(
				`${theme.fg("text", inputBuffer)}${theme.inverse(" ")}`,
				width,
			);
			const statusLine = renderStatusLine(width, theme);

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
			const out: string[] = [];
			for (let i = 0; i < contentHeight; i += 1) {
				out.push(truncateToWidth(visible[i] ?? "", width));
			}
			out.push(border);
			out.push(inputLine);
			out.push(border);
			out.push(statusLine);
			return out;
		},
		handleInput(data: string): boolean {
			// Let ↓ step straight into the symmetric bottom session switcher
			// (landing on this active row so ↑ steps up to `main`).
			if (matchesKey(data, Key.down)) {
				return false;
			}
			if (matchesKey(data, Key.escape)) {
				if (inputBuffer.length > 0) {
					inputBuffer = "";
					return true;
				}
				return false;
			}
			if (matchesKey(data, Key.enter)) {
				submitInput();
				return true;
			}
			if (matchesKey(data, Key.backspace)) {
				if (inputBuffer.length > 0) {
					inputBuffer = inputBuffer.slice(0, -1);
				}
				return true;
			}
			if (matchesKey(data, Key.ctrl("c"))) {
				if (inputBuffer.length > 0) {
					inputBuffer = "";
					return true;
				}
				return false;
			}
			if (matchesKey(data, Key.ctrl("x")) && isRunning()) {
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
			if (matchesKey(data, Key.up) && inputBuffer.length === 0) {
				autoFollow = false;
				scrollOffset = Math.max(0, scrollOffset - 1);
				return true;
			}
			if (data.length === 1 && data >= " " && data !== "\x7f") {
				inputBuffer += data;
				return true;
			}
			return false;
		},
	};
}
