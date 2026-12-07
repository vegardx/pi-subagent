export const SUBAGENT_LIVE_CHANNEL = "pi-subagent:v1:live" as const;

export type LivePhase =
	| "starting"
	| "thinking"
	| "responding"
	| "tool"
	| "idle"
	| "done"
	| "failed";

export type LiveEntry =
	| {
			readonly kind: "assistant";
			readonly text: string;
			readonly streaming: boolean;
			readonly timestamp: number;
	  }
	| {
			readonly kind: "thinking";
			readonly summary: string;
			readonly timestamp: number;
	  }
	| {
			readonly kind: "tool";
			readonly toolCallId: string;
			readonly toolName: string;
			readonly target?: string;
			readonly summary: string;
			readonly status: "running" | "done" | "error";
			readonly startedAt: number;
			readonly durationMs?: number;
			readonly outputTail?: string;
	  }
	| {
			readonly kind: "note";
			readonly text: string;
			readonly timestamp: number;
	  };

export interface LiveRunSnapshot {
	readonly runId: string;
	readonly attemptId: string;
	readonly startedAt: number;
	readonly updatedAt: number;
	readonly phase: LivePhase;
	readonly currentActivity: string;
	readonly currentTool?: string;
	readonly turns: number;
	readonly totalTokens: number;
	readonly entries: readonly LiveEntry[];
}

const MAX_ENTRIES = 160;
const MAX_ASSISTANT_CHARS = 16_000;
const MAX_TOOL_TAIL_CHARS = 400;

function compactSingleLine(value: string, maxChars = 96): string {
	const cleaned = value.replace(/\s+/g, " ").trim();
	if (cleaned.length <= maxChars) return cleaned;
	return `${cleaned.slice(0, maxChars - 1)}…`;
}

export function extractToolTarget(args: unknown): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	const rec = args as Record<string, unknown>;
	const candidate =
		(typeof rec.command === "string" && rec.command) ||
		(typeof rec.path === "string" && rec.path) ||
		(typeof rec.pattern === "string" && rec.pattern) ||
		(typeof rec.query === "string" && rec.query) ||
		(typeof rec.ref === "string" && rec.ref) ||
		(typeof rec.intent === "string" && rec.intent) ||
		(Array.isArray(rec.paths) && typeof rec.paths[0] === "string"
			? rec.paths.join(", ")
			: "");
	return candidate ? compactSingleLine(candidate, 120) : undefined;
}

export function summarizeToolCall(toolName: string, args: unknown): string {
	const target = extractToolTarget(args);
	if (!target) return toolName;
	return compactSingleLine(`${toolName} ${target}`, 88);
}

function extractResultTail(result: unknown): string | undefined {
	if (!result || typeof result !== "object") return undefined;
	const content = (result as { content?: unknown }).content;
	if (!Array.isArray(content)) return undefined;
	const texts: string[] = [];
	for (const part of content) {
		if (
			part &&
			typeof part === "object" &&
			(part as { type?: unknown }).type === "text" &&
			typeof (part as { text?: unknown }).text === "string"
		) {
			texts.push((part as { text: string }).text);
		}
	}
	const combined = texts.join("\n").trim();
	if (!combined) return undefined;
	if (combined.length <= MAX_TOOL_TAIL_CHARS) return combined;
	return `…${combined.slice(-MAX_TOOL_TAIL_CHARS)}`;
}

function extractAssistantText(message: unknown): {
	readonly text: string;
	readonly thinking: string;
	readonly tokens: number | undefined;
} {
	if (!message || typeof message !== "object") {
		return { text: "", thinking: "", tokens: undefined };
	}
	const rec = message as {
		content?: unknown;
		usage?: { totalTokens?: unknown };
	};
	const textParts: string[] = [];
	const thinkingParts: string[] = [];
	if (Array.isArray(rec.content)) {
		for (const part of rec.content) {
			if (!part || typeof part !== "object") continue;
			const block = part as {
				type?: unknown;
				text?: unknown;
				thinking?: unknown;
			};
			if (block.type === "text" && typeof block.text === "string") {
				textParts.push(block.text);
			} else if (
				block.type === "thinking" &&
				typeof block.thinking === "string"
			) {
				thinkingParts.push(block.thinking);
			}
		}
	}
	const rawText = textParts.join("");
	const text =
		rawText.length > MAX_ASSISTANT_CHARS
			? `…${rawText.slice(-MAX_ASSISTANT_CHARS)}`
			: rawText;
	const thinking = thinkingParts.join("");
	const tokens =
		typeof rec.usage?.totalTokens === "number" &&
		Number.isFinite(rec.usage.totalTokens)
			? rec.usage.totalTokens
			: undefined;
	return { text, thinking, tokens };
}

export function formatElapsed(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1_000));
	const hours = Math.floor(totalSeconds / 3_600);
	const minutes = Math.floor((totalSeconds % 3_600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) return `${hours}h ${minutes}m`;
	if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
	return `${seconds}s`;
}

export function formatTokenCount(tokens: number): string {
	if (tokens < 1_000) return `${Math.round(tokens)}`;
	if (tokens < 1_000_000) return `${(tokens / 1_000).toFixed(1)}k`;
	return `${(tokens / 1_000_000).toFixed(2)}m`;
}

/**
 * Bounded in-memory tracker that translates raw Pi `AgentSessionEvent` objects
 * into a concise, live-renderable snapshot for the dock and full-screen view.
 */
export class LiveRunTracker {
	private readonly runId: string;
	private attemptId: string;
	private readonly startedAt: number;
	private updatedAt: number;
	private phase: LivePhase = "starting";
	private currentActivity: string;
	private currentTool: string | undefined;
	private turns = 0;
	private totalTokens = 0;
	private entries: LiveEntry[] = [];
	private streamingAssistantIndex: number | undefined;
	private readonly activeTools = new Map<string, number>();

	constructor(runId: string, attemptId: string, initialGoal?: string) {
		const now = Date.now();
		this.runId = runId;
		this.attemptId = attemptId;
		this.startedAt = now;
		this.updatedAt = now;
		this.currentActivity = initialGoal
			? compactSingleLine(initialGoal, 72)
			: "Starting VM…";
	}

	private pushEntry(entry: LiveEntry): number {
		this.entries.push(entry);
		if (this.entries.length > MAX_ENTRIES) {
			const drop = this.entries.length - MAX_ENTRIES;
			this.entries = this.entries.slice(drop);
			if (this.streamingAssistantIndex !== undefined) {
				this.streamingAssistantIndex =
					this.streamingAssistantIndex >= drop
						? this.streamingAssistantIndex - drop
						: undefined;
			}
			for (const [id, idx] of this.activeTools) {
				if (idx >= drop) this.activeTools.set(id, idx - drop);
				else this.activeTools.delete(id);
			}
		}
		return this.entries.length - 1;
	}

	setAttempt(attemptId: string): void {
		this.attemptId = attemptId;
		this.updatedAt = Date.now();
		this.phase = "starting";
		this.currentActivity = "Starting attempt…";
	}

	addNote(text: string): LiveRunSnapshot {
		this.updatedAt = Date.now();
		this.pushEntry({ kind: "note", text, timestamp: this.updatedAt });
		return this.snapshot();
	}

	markTerminal(
		status: "done" | "failed",
		summary?: string,
		tokens?: number,
	): LiveRunSnapshot {
		this.updatedAt = Date.now();
		this.phase = status;
		this.currentTool = undefined;
		if (tokens !== undefined && tokens > this.totalTokens) {
			this.totalTokens = tokens;
		}
		if (summary) this.currentActivity = compactSingleLine(summary, 72);
		if (this.streamingAssistantIndex !== undefined) {
			const current = this.entries[this.streamingAssistantIndex];
			if (current?.kind === "assistant" && current.streaming) {
				this.entries[this.streamingAssistantIndex] = {
					...current,
					streaming: false,
				};
			}
			this.streamingAssistantIndex = undefined;
		}
		return this.snapshot();
	}

	/** Apply one raw `AgentSessionEvent` from the in-process subagent session. */
	applySessionEvent(raw: unknown): LiveRunSnapshot | undefined {
		if (!raw || typeof raw !== "object") return undefined;
		const event = raw as Record<string, unknown>;
		const type = typeof event.type === "string" ? event.type : "";
		const now = Date.now();

		switch (type) {
			case "turn_start": {
				this.updatedAt = now;
				this.turns += 1;
				this.phase = "thinking";
				if (!this.currentTool) this.currentActivity = "Thinking…";
				return this.snapshot();
			}
			case "turn_end": {
				this.updatedAt = now;
				const extracted = extractAssistantText(event.message);
				if (extracted.tokens !== undefined) {
					this.totalTokens = Math.max(this.totalTokens, extracted.tokens);
				}
				if (this.activeTools.size === 0 && this.phase !== "done") {
					this.phase = "idle";
				}
				return this.snapshot();
			}
			case "message_start": {
				const msg = event.message as { role?: unknown } | undefined;
				if (msg?.role !== "assistant") return undefined;
				this.updatedAt = now;
				this.phase = "thinking";
				this.streamingAssistantIndex = undefined;
				return this.snapshot();
			}
			case "message_update": {
				const msg = event.message as { role?: unknown } | undefined;
				if (msg?.role !== "assistant") return undefined;
				const extracted = extractAssistantText(msg);
				this.updatedAt = now;
				if (extracted.tokens !== undefined) {
					this.totalTokens = Math.max(this.totalTokens, extracted.tokens);
				}
				if (extracted.text.length > 0) {
					this.phase = "responding";
					if (!this.currentTool) {
						const lastLine =
							extracted.text
								.trim()
								.split("\n")
								.findLast((l) => l.trim().length > 0) ?? "Responding…";
						this.currentActivity = compactSingleLine(lastLine, 72);
					}
					if (this.streamingAssistantIndex === undefined) {
						this.streamingAssistantIndex = this.pushEntry({
							kind: "assistant",
							text: extracted.text,
							streaming: true,
							timestamp: now,
						});
					} else {
						this.entries[this.streamingAssistantIndex] = {
							kind: "assistant",
							text: extracted.text,
							streaming: true,
							timestamp: now,
						};
					}
					return this.snapshot();
				}
				if (extracted.thinking.length > 0) {
					this.phase = "thinking";
					if (!this.currentTool) this.currentActivity = "Thinking…";
					return this.snapshot();
				}
				return undefined;
			}
			case "message_end": {
				const msg = event.message as { role?: unknown } | undefined;
				if (msg?.role !== "assistant") return undefined;
				const extracted = extractAssistantText(msg);
				this.updatedAt = now;
				if (extracted.tokens !== undefined) {
					this.totalTokens = Math.max(this.totalTokens, extracted.tokens);
				}
				if (extracted.text.length > 0) {
					if (this.streamingAssistantIndex === undefined) {
						this.pushEntry({
							kind: "assistant",
							text: extracted.text,
							streaming: false,
							timestamp: now,
						});
					} else {
						this.entries[this.streamingAssistantIndex] = {
							kind: "assistant",
							text: extracted.text,
							streaming: false,
							timestamp: now,
						};
					}
				}
				this.streamingAssistantIndex = undefined;
				return this.snapshot();
			}
			case "tool_execution_start": {
				const toolCallId =
					typeof event.toolCallId === "string"
						? event.toolCallId
						: `tool-${now}`;
				const toolName =
					typeof event.toolName === "string" ? event.toolName : "tool";
				const target = extractToolTarget(event.args);
				const summary = summarizeToolCall(toolName, event.args);
				this.updatedAt = now;
				this.phase = "tool";
				this.currentTool = toolName;
				this.currentActivity = summary;
				const idx = this.pushEntry({
					kind: "tool",
					toolCallId,
					toolName,
					...(target ? { target } : {}),
					summary,
					status: "running",
					startedAt: now,
				});
				this.activeTools.set(toolCallId, idx);
				return this.snapshot();
			}
			case "tool_execution_update": {
				const toolCallId =
					typeof event.toolCallId === "string" ? event.toolCallId : "";
				const idx = this.activeTools.get(toolCallId);
				if (idx === undefined) return undefined;
				const existing = this.entries[idx];
				if (existing?.kind !== "tool") return undefined;
				const outputTail = extractResultTail(event.partialResult);
				if (!outputTail) return undefined;
				this.updatedAt = now;
				this.entries[idx] = { ...existing, outputTail };
				return this.snapshot();
			}
			case "tool_execution_end": {
				const toolCallId =
					typeof event.toolCallId === "string" ? event.toolCallId : "";
				const idx = this.activeTools.get(toolCallId);
				this.activeTools.delete(toolCallId);
				this.updatedAt = now;
				const isError = event.isError === true;
				const outputTail = extractResultTail(event.result);
				if (idx !== undefined) {
					const existing = this.entries[idx];
					if (existing?.kind === "tool") {
						this.entries[idx] = {
							...existing,
							status: isError ? "error" : "done",
							durationMs: Math.max(0, now - existing.startedAt),
							...(outputTail ? { outputTail } : {}),
						};
					}
				}
				if (this.activeTools.size === 0) {
					this.currentTool = undefined;
					this.phase = "thinking";
				}
				return this.snapshot();
			}
			default:
				return undefined;
		}
	}

	snapshot(): LiveRunSnapshot {
		return {
			runId: this.runId,
			attemptId: this.attemptId,
			startedAt: this.startedAt,
			updatedAt: this.updatedAt,
			phase: this.phase,
			currentActivity: this.currentActivity,
			...(this.currentTool ? { currentTool: this.currentTool } : {}),
			turns: this.turns,
			totalTokens: this.totalTokens,
			entries: [...this.entries],
		};
	}
}
