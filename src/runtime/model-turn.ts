import {
	type AssistantMessage,
	isRetryableAssistantError,
} from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

/**
 * How long an attempt rides out a lost connection or a busy provider: seven
 * retries over about three minutes (2, 4, 8, 16, 32, 60, 60 s). The attempt
 * keeps its VM and its conversation meanwhile, which a new attempt would not.
 * The waits count towards `attemptTimeoutMs`.
 */
export const MODEL_RETRY = Object.freeze({
	enabled: true,
	maxRetries: 7,
	baseDelayMs: 2_000,
	maxAgentDelayMs: 60_000,
});

/** The model's last turn ended without finishing its answer. */
export class ModelTurnError extends Error {
	/** `cut-off`: the output limit ended it. Otherwise the provider failed. */
	readonly reason: "transient" | "refused" | "cut-off";

	constructor(reason: ModelTurnError["reason"], message: string) {
		super(message);
		this.name = "ModelTurnError";
		this.reason = reason;
	}
}

/**
 * Throws unless the session's last assistant turn since `firstMessageIndex`
 * finished. Pi reports a provider failure as a message, not an exception, so
 * without this a dropped connection reads as a short answer.
 */
export function requireFinishedTurn(
	messages: AgentSession["messages"],
	firstMessageIndex: number,
	options: { allowCutOff?: boolean } = {},
): void {
	const last = messages
		.slice(firstMessageIndex)
		.findLast(
			(message): message is AssistantMessage => message.role === "assistant",
		);
	if (!last) throw new ModelTurnError("refused", "The model gave no answer");
	if (last.stopReason === "stop" || last.stopReason === "toolUse") return;
	if (last.stopReason === "length") {
		if (options.allowCutOff) return;
		throw new ModelTurnError(
			"cut-off",
			"The model's answer was cut off at its output limit",
		);
	}
	throw new ModelTurnError(
		isRetryableAssistantError(last) ? "transient" : "refused",
		last.errorMessage?.trim() ||
			`The model's turn ended as ${last.stopReason} without an answer`,
	);
}
