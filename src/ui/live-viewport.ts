import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
	Key,
	Markdown,
	type MarkdownTheme,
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

export interface LiveViewportRenderContext {
	readonly inputFocused: boolean;
}

/** Mirror of `@vegardx/pi-dock`'s `DockViewport`. */
export interface LiveSubagentViewport {
	renderBody(
		width: number,
		height: number,
		theme: Theme,
		context?: LiveViewportRenderContext,
	): string[];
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
const TOOL_NAME_COL = 8;

function markdownThemeFor(theme: Theme): MarkdownTheme {
	const safeItalic = (text: string) =>
		typeof theme.italic === "function" ? theme.italic(text) : text;
	const safeUnderline = (text: string) =>
		typeof theme.underline === "function" ? theme.underline(text) : text;
	const safeStrike = (text: string) =>
		typeof theme.strikethrough === "function"
			? theme.strikethrough(text)
			: text;
	return {
		heading: (text) => theme.bold(theme.fg("accent", text)),
		link: (text) => theme.fg("accent", text),
		linkUrl: (text) => theme.fg("dim", text),
		code: (text) => theme.fg("accent", text),
		codeBlock: (text) => text,
		codeBlockBorder: (text) => theme.fg("borderMuted", text),
		quote: (text) => theme.fg("muted", text),
		quoteBorder: (text) => theme.fg("borderMuted", text),
		hr: (text) => theme.fg("borderMuted", text),
		listBullet: (text) => theme.fg("accent", text),
		bold: (text) => theme.bold(text),
		italic: safeItalic,
		strikethrough: safeStrike,
		underline: safeUnderline,
	};
}

function renderMarkdownBlock(
	text: string,
	width: number,
	theme: Theme,
): string[] {
	const md = new Markdown(text, 1, 0, markdownThemeFor(theme));
	return md.render(Math.max(16, width));
}

function padRight(text: string, target: number): string {
	const clipped = truncateToWidth(text, target);
	const pad = Math.max(0, target - visibleWidth(clipped));
	return `${clipped}${" ".repeat(pad)}`;
}

function composeColumns(left: string, right: string, width: number): string {
	if (!right) return truncateToWidth(left, width);
	const rightW = visibleWidth(right);
	if (rightW + 2 >= width) return truncateToWidth(left, width);
	const clippedLeft = truncateToWidth(left, Math.max(0, width - rightW - 2));
	const gap = Math.max(2, width - visibleWidth(clippedLeft) - rightW);
	return truncateToWidth(`${clippedLeft}${" ".repeat(gap)}${right}`, width);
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
 * session: Markdown transcript and structured tool blocks above, direct-typing
 * input box (`─── / > ▌ / ───`) with matching accent borders (hiding the block
 * cursor when focus moves into the switcher), and matching 1-line status bar.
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
				return [` ${theme.fg("dim", "Loading verified handoff diff…")}`];
			}
			if (!diffLines || diffLines.length === 0) {
				return [` ${theme.fg("dim", "(empty diff)")}`];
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
				return renderMarkdownBlock(finalOutput, width, theme);
			}
			const activity = live?.currentActivity ?? "Starting Gondolin VM…";
			lines.push(
				truncateToWidth(
					` ${theme.fg("accent", spinnerFrame)} ${theme.fg("muted", activity)}`,
					width,
				),
			);
			return lines;
		}

		let previousKind: string | undefined;
		for (const entry of entries) {
			// Add clean vertical breathing space whenever switching between
			// assistant prose and tool-execution blocks.
			if (
				previousKind !== undefined &&
				(previousKind !== entry.kind || entry.kind === "assistant")
			) {
				lines.push("");
			}

			if (entry.kind === "assistant") {
				lines.push(...renderMarkdownBlock(entry.text, width, theme));
			} else if (entry.kind === "tool") {
				const statusIcon =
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
				const right = dur
					? `${statusIcon} ${theme.fg("dim", dur)}`
					: statusIcon;
				const toolTitle = theme.bold(
					theme.fg("toolTitle", padRight(entry.toolName, TOOL_NAME_COL)),
				);
				const target = entry.target
					? theme.fg(
							entry.status === "running" ? "text" : "muted",
							entry.target,
						)
					: "";
				const left = ` ${toolTitle} ${target}`;
				lines.push(composeColumns(left, right, width));

				if (entry.outputTail && entry.status !== "done") {
					const bar = theme.fg("borderMuted", "│");
					const tailLines = entry.outputTail.split("\n").slice(-4);
					for (const tail of tailLines) {
						lines.push(
							truncateToWidth(`   ${bar} ${theme.fg("dim", tail)}`, width),
						);
					}
				}
			} else if (entry.kind === "note") {
				lines.push(
					truncateToWidth(` ${theme.fg("warning", entry.text)}`, width),
				);
			}
			previousKind = entry.kind;
		}

		if (isRunning() && live?.phase === "thinking") {
			if (lines.length > 0 && lines.at(-1) !== "") lines.push("");
			const label =
				typeof theme.italic === "function"
					? theme.italic("Thinking…")
					: "Thinking…";
			lines.push(
				truncateToWidth(
					` ${theme.fg("accent", spinnerFrame)} ${theme.fg("dim", label)}`,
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
		return composeColumns(left, right, width);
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
		renderBody(
			width: number,
			height: number,
			theme: Theme,
			context?: LiveViewportRenderContext,
		): string[] {
			const inputFocused = context?.inputFocused ?? true;
			const border = theme.fg("borderAccent", "─".repeat(width));
			const cursor = inputFocused ? theme.inverse(" ") : "";
			const inputLine = truncateToWidth(
				`${theme.fg("text", inputBuffer)}${cursor}`,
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
