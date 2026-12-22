import { randomUUID } from "node:crypto";
import path from "node:path";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ArtifactStore } from "../src/artifacts/store.js";
import { RunJournal } from "../src/persistence/journal.js";
import { acquireRunLease } from "../src/persistence/run-lease.js";
import { runNativeAttempt } from "../src/runtime/attempt.js";
import type { VmCapacityManager } from "../src/sandbox/capacity.js";
import { createGondolinAttemptSandbox } from "../src/sandbox/gondolin.js";
import {
	attemptAgent,
	attemptPlan,
	fakeSandbox,
} from "./support/attempt-fixtures.js";

/*
 * Whole attempts over a real Pi session whose provider follows a script. Only
 * the VM and the length of the retry waits are stand-ins.
 */

const faux = fauxProvider();

vi.mock("../src/sandbox/gondolin.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/sandbox/gondolin.js")>()),
	createGondolinAttemptSandbox: vi.fn(),
}));
vi.mock("../src/preflight/models.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/preflight/models.js")>()),
	resolveExactPiModel: async () => ({ model: faux.getModel() }),
}));
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
	...(await importOriginal<typeof import("@earendil-works/pi-coding-agent")>()),
	getAgentDir: () => path.resolve(".pi", "test-model-turn-agent"),
}));
vi.mock("../src/runtime/model-turn.js", async (importOriginal) => {
	const original =
		await importOriginal<typeof import("../src/runtime/model-turn.js")>();
	return {
		...original,
		MODEL_RETRY: { ...original.MODEL_RETRY, baseDelayMs: 1 },
	};
});

const dropped = (text = "") =>
	fauxAssistantMessage(text, {
		stopReason: "error",
		errorMessage: "fetch failed: ECONNRESET",
	});

async function attempt(
	responses: FauxResponseStep[],
	outputSchema?: Record<string, unknown>,
) {
	const runId = `run_${randomUUID().replaceAll("-", "")}`;
	const root = path.resolve(".pi", "test-model-turn", runId);
	const lease = await acquireRunLease({
		root: path.join(root, "leases"),
		runId,
	});
	const modelRuntime = await ModelRuntime.create({
		authPath: path.join(root, "auth.json"),
		modelsPath: null,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	faux.setResponses(responses);
	return runNativeAttempt({
		plan: attemptPlan({
			runId,
			attemptTimeoutMs: 30_000,
			...(outputSchema ? { outputSchema } : {}),
		}),
		agent: attemptAgent,
		workspacePath: root,
		modelRuntime,
		capacity: {} as VmCapacityManager,
		lease,
		journal: await RunJournal.open(path.join(root, "runs"), runId, lease),
		artifactStore: await ArtifactStore.open({
			root: path.join(root, "blobs"),
			maxArtifactBytes: 1024,
			maxTotalBytes: 4096,
			lease,
		}),
		skills: { catalog: [], preloadPrompt: "" },
		contextFiles: { files: [] },
		sessionRoot: path.join(root, "sessions"),
	});
}

const verdict = {
	type: "object",
	properties: { ok: { type: "boolean" } },
	required: ["ok"],
	additionalProperties: false,
};
const answer = fauxAssistantMessage(
	[fauxToolCall("final_answer", { value: { ok: true } })],
	{ stopReason: "toolUse" },
);

describe("an attempt whose connection drops", () => {
	beforeEach(() => {
		vi.mocked(createGondolinAttemptSandbox).mockImplementation(async () =>
			fakeSandbox(),
		);
	});

	it("continues once the connection is back", async () => {
		const { result, output } = await attempt([
			dropped(),
			dropped("half an ans"),
			fauxAssistantMessage("the whole answer"),
		]);
		expect(result.status).toBe("completed");
		expect(output).toBe("the whole answer");
	});

	it("never counts a partial answer as finished", async () => {
		const { result, error } = await attempt(
			Array.from({ length: 8 }, () => dropped("half an ans")),
		);
		expect(result.status).toBe("failed");
		expect(result.failure).toMatchObject({
			code: "provider-transient",
			origin: "provider",
			retry: "backoff",
			retryAfterMs: 30_000,
		});
		expect(error).toContain("ECONNRESET");
		expect(faux.getPendingResponseCount()).toBe(0);
	});

	it("does not ask a failed provider to repair structured output", async () => {
		const { result } = await attempt(
			Array.from({ length: 12 }, () => dropped()),
			verdict,
		);
		expect(result.failure?.code).toBe("provider-transient");
		expect(faux.getPendingResponseCount()).toBe(4);
	});

	it("still asks again when the model forgot the structured answer", async () => {
		const { result, structuredOutput } = await attempt(
			[fauxAssistantMessage("Done."), answer],
			verdict,
		);
		expect(result.status).toBe("completed");
		expect(structuredOutput).toEqual({ ok: true });
	});

	it("fails at once on an error that waiting cannot fix", async () => {
		const { result } = await attempt([
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "401 unauthorized",
			}),
			fauxAssistantMessage("not reached"),
		]);
		expect(result.failure).toMatchObject({
			code: "authentication",
			retry: "never",
		});
		expect(faux.getPendingResponseCount()).toBe(1);
	});

	it("fails an answer cut off at the output limit", async () => {
		const { result } = await attempt([
			fauxAssistantMessage("half an ans", { stopReason: "length" }),
		]);
		expect(result.status).toBe("failed");
		expect(result.failure).toMatchObject({
			code: "model-output",
			origin: "model",
		});
	});
});
