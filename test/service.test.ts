import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
	createEventBus,
	type EventBus,
	type ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { WEB_TOOL_DECLARATIONS } from "@vegardx/pi-web";
import { describe, expect, it, vi } from "vitest";
import type { RunResult } from "../src/contracts.js";
import type {
	ExactModelRequest,
	SubagentRequest,
} from "../src/launch-contracts.js";
import { registerModelAdmissionProvider } from "../src/model-admission-provider.js";
import { AttemptRecordStore } from "../src/persistence/attempt-record.js";
import { RunJournal } from "../src/persistence/journal.js";
import { OperationIndex } from "../src/persistence/operation-index.js";
import { acquireRunLease } from "../src/persistence/run-lease.js";
import { RunRecordStore } from "../src/persistence/run-record.js";
import type { DiscoveredAgent } from "../src/preflight/agents.js";
import { verifyLaunchPlanIdentity } from "../src/preflight/compile.js";
import { digestFileResource } from "../src/preflight/resources.js";
import { preflightWorkspace } from "../src/preflight/workspace.js";
import type { HostToolDeclaration } from "../src/runtime/host-tools.js";
import { createVmCapacityManager } from "../src/sandbox/capacity.js";
import {
	createSubagentService,
	type ResumeInput,
	RetryBackoffError,
} from "../src/service.js";
import { registerSessionModelProvider } from "../src/session-model-provider.js";
import {
	createReadOnlySnapshot,
	finalizeWorktreeHandoff,
	handoffRefName,
	listRunSnapshots,
	readWorktreeRecord,
	removeReadOnlySnapshot,
	type WorktreeRecord,
} from "../src/workspace/worktree.js";

const execFileAsync = promisify(execFile);
const hash = "a".repeat(64);

async function fixture(name: string) {
	const root = path.join(
		tmpdir(),
		`pi-subagent-service-${name}-${randomUUID()}`,
	);
	const repository = path.join(root, "repository");
	await mkdir(repository, { recursive: true });
	await execFileAsync("git", ["init", "--quiet"], { cwd: repository });
	await execFileAsync("git", ["config", "user.name", "Qualification"], {
		cwd: repository,
	});
	await execFileAsync(
		"git",
		["config", "user.email", "qualification@example.invalid"],
		{ cwd: repository },
	);
	await writeFile(path.join(repository, "file.txt"), "content\n");
	await execFileAsync("git", ["add", "."], { cwd: repository });
	await execFileAsync(
		"git",
		["-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "initial"],
		{
			cwd: repository,
		},
	);
	const agentPath = path.join(root, "worker.md");
	await writeFile(agentPath, "worker prompt\n");
	const agentDigest = await digestFileResource(agentPath);
	const limits = {
		cumulativeRuntimeMs: 60_000,
		attemptTimeoutMs: 30_000,
		totalTokens: 100_000,
		cost: 10,
		outputBytes: 4096,
		workspaceWriteBytes: 0,
		retries: 1,
		resumes: 1,
	};
	const model = {
		provider: "github-copilot",
		id: "gpt-5.6-luna",
		thinking: "low" as const,
	};
	const agent = {
		name: "worker",
		displayName: "Worker",
		source: agentDigest.canonicalPath,
		sha256: agentDigest.sha256,
		defaultModel: model,
		allowedModels: ["github-copilot/gpt-5.6-luna:low"],
		tools: ["read"],
		preloadSkills: [],
		contextScopes: [],
		workspaceModes: ["read-only" as const],
		limitCeiling: limits,
		memoryCeilingBytes: 1024 * 1024 * 1024,
		prompt: "worker prompt",
		scope: "global" as const,
	};
	const request: SubagentRequest = {
		operationId: "operation-1",
		agent: "worker",
		task: { goal: "Read", context: [], instructions: ["Return result"] },
		contextMode: "fresh",
		model,
		tools: ["read"],
		preloadSkills: [],
		contextScopes: [],
		workspace: { mode: "read-only", cwd: repository },
		limits,
	};
	return { root, repository, agent, request };
}

function result(runId: string, status: RunResult["status"]): RunResult {
	const failures: Partial<
		Record<RunResult["status"], NonNullable<RunResult["failure"]>>
	> = {
		failed: {
			code: "timeout",
			origin: "service",
			retry: "manual",
			message: "test failure",
			guidance: "retry manually",
		},
		cancelled: {
			code: "cancellation",
			origin: "operator",
			retry: "never",
			message: "test cancellation",
			guidance: "start a new run",
		},
		interrupted: {
			code: "seat-interruption",
			origin: "operator",
			retry: "resume",
			message: "test interruption",
			guidance: "resume",
		},
		"cleanup-blocked": {
			code: "sandbox-cleanup",
			origin: "sandbox",
			retry: "reconcile",
			message: "test cleanup block",
			guidance: "reconcile",
		},
	};
	return {
		runId,
		status,
		...(failures[status] ? { failure: failures[status] } : {}),
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: 0,
		},
		usageComplete: true,
		runtimeMs: 100,
		sandboxCleanup: "proved",
		workspaceCleanup: "not-needed",
		truncated: false,
	};
}

function searchHostTool(): HostToolDeclaration {
	const declaration = WEB_TOOL_DECLARATIONS.find(
		(tool) => tool.name === "search",
	);
	if (!declaration) throw new Error("pi-web search declaration missing");
	return {
		name: declaration.name,
		label: declaration.label,
		description: declaration.description,
		promptGuidelines: declaration.promptGuidelines,
		parameters: declaration.parameters,
		authority: declaration.authority,
		source: "@vegardx/pi-web/service-provider@4#search",
		identitySha256: declaration.identitySha256,
		execute: async () => ({
			content: [{ type: "text", text: "result" }],
			details: {},
		}),
	};
}

async function serviceFor(
	name: string,
	executeAttempt?: Parameters<
		typeof createSubagentService
	>[0]["executeAttempt"],
	hostTools: readonly HostToolDeclaration[] = [],
	maxTaskCost?: number,
	discover: (
		data: Awaited<ReturnType<typeof fixture>>,
	) => Promise<readonly DiscoveredAgent[]> = async () => [],
) {
	const data = await fixture(name);
	data.agent.tools.push(...hostTools.map((tool) => tool.name));
	const agentDir = path.join(data.root, "agent");
	await mkdir(agentDir, { recursive: true });
	const service = await createSubagentService({
		root: path.join(data.root, "state"),
		agentDir,
		agents: new Map([
			[data.agent.name, data.agent],
			...(await discover(data)).map((agent) => [agent.name, agent] as const),
		]),
		modelRuntime: {} as ModelRuntime,
		capacity: await createVmCapacityManager({
			root: path.join(data.root, "capacity"),
			maxSlots: 2,
		}),
		sandbox: {
			packageVersion: "0.14.0",
			imageSha256: hash,
			mountPolicySha256: hash,
			networkPolicySha256: hash,
			capacityPolicySha256: hash,
			rootfsPolicySha256: hash,
			guestDiskBytes: 2 * 1024 * 1024 * 1024,
		},
		resolveModel: async (model) => model,
		hostTools,
		...(maxTaskCost === undefined ? {} : { maxTaskCost }),
		...(executeAttempt ? { executeAttempt } : {}),
	});
	return { ...data, service };
}

async function worktreeServiceFor(
	name: string,
	executeAttempt: NonNullable<
		Parameters<typeof createSubagentService>[0]["executeAttempt"]
	>,
) {
	const data = await fixture(name);
	const agent = { ...data.agent, workspaceModes: ["worktree" as const] };
	data.request.workspace = { mode: "worktree", cwd: data.repository };
	const service = await createSubagentService({
		root: path.join(data.root, "state"),
		agentDir: path.join(data.root, "agent"),
		agents: new Map([[agent.name, agent]]),
		modelRuntime: {} as ModelRuntime,
		capacity: await createVmCapacityManager({
			root: path.join(data.root, "capacity"),
			maxSlots: 1,
		}),
		sandbox: {
			packageVersion: "0.14.0",
			imageSha256: hash,
			mountPolicySha256: hash,
			networkPolicySha256: hash,
			capacityPolicySha256: hash,
			rootfsPolicySha256: hash,
			guestDiskBytes: 2 * 1024 * 1024 * 1024,
		},
		resolveModel: async (model) => model,
		executeAttempt,
	});
	return { ...data, agent, service };
}

async function reopenService(data: { root: string; agent: DiscoveredAgent }) {
	return createSubagentService({
		root: path.join(data.root, "state"),
		agentDir: path.join(data.root, "agent"),
		agents: new Map([[data.agent.name, data.agent]]),
		modelRuntime: {} as ModelRuntime,
		capacity: await createVmCapacityManager({
			root: path.join(data.root, "restart-capacity"),
			maxSlots: 2,
		}),
		sandbox: {
			packageVersion: "0.14.0",
			imageSha256: hash,
			mountPolicySha256: hash,
			networkPolicySha256: hash,
			capacityPolicySha256: hash,
			rootfsPolicySha256: hash,
			guestDiskBytes: 2 * 1024 * 1024 * 1024,
		},
		resolveModel: async (model) => model,
	});
}

describe("foreground subagent service", () => {
	it("enforces the configurable task cost policy before preflight", async () => {
		const data = await serviceFor("cost-policy", undefined, [], 5);
		const client = data.service.forOwner({ id: "owner-cost-policy" });
		await expect(
			client.preflight({
				...data.request,
				limits: { ...data.request.limits, cost: 5.01 },
			}),
		).rejects.toThrow("service policy maximum of $5");
		await expect(
			client.preflight({
				...data.request,
				limits: { ...data.request.limits, cost: 5 },
			}),
		).resolves.toMatchObject({ launchPlan: { limits: { cost: 5 } } });
		await data.service.shutdown();
	});

	it("binds host-brokered tools into preflight and attempt execution", async () => {
		const hostTool = searchHostTool();
		let projected: readonly HostToolDeclaration[] = [];
		const data = await serviceFor(
			"host-tool",
			async (input) => {
				projected = input.hostTools ?? [];
				const execution = {
					result: result(input.plan.runId, "completed"),
					output: "host tool projected",
					sessionFile: undefined,
					handoff: undefined,
					structuredOutput: undefined,
					error: undefined,
				};
				await input.journal.writeSnapshot(execution);
				return execution;
			},
			[hostTool],
		);
		const client = data.service.forOwner({ id: "owner-host-tool" });
		const preflight = await client.preflight({
			...data.request,
			operationId: "operation-host-tool",
			tools: ["search"],
		});
		const grant = preflight.launchPlan.resources.find(
			(resource) => resource.kind === "tool" && resource.name === "search",
		);
		expect(grant).toEqual({
			kind: "tool",
			name: "search",
			source: hostTool.source,
			sha256: hostTool.identitySha256,
		});
		const receipt = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		expect((await client.wait(receipt.runId)).result.status).toBe("completed");
		expect(projected.map((tool) => tool.name)).toEqual(["search"]);
	});

	it("preflights, launches idempotently, waits, and scopes owners", async () => {
		const data = await serviceFor("success", async (input) => {
			await input.journal.append("fake-attempt", {});
			const output = await input.artifactStore.put("done", "text/plain");
			const execution = {
				result: { ...result(input.plan.runId, "completed"), output },
				output: "done",
				sessionFile: "/session.jsonl",
				handoff: undefined,
				structuredOutput: undefined,
				error: undefined,
			};
			await input.journal.writeSnapshot(execution);
			return execution;
		});
		const observations: string[] = [];
		const unsubscribe = data.service.subscribe((event) => {
			observations.push(`${event.runId}:${event.status}`);
		});
		const client = data.service.forOwner({ id: "owner-a" });
		const preflight = await client.preflight(data.request);
		const [first, duplicate] = await Promise.all([
			client.launch(preflight.preflightId, preflight.identitySha256),
			client.launch(preflight.preflightId, preflight.identitySha256),
		]);
		expect(duplicate.runId).toBe(first.runId);
		const completed = await client.wait(first.runId);
		expect(completed.output).toBe("done");
		const outputRef = completed.result.output;
		expect(outputRef).toBeDefined();
		if (!outputRef) throw new Error("output artifact missing");
		expect(
			(await client.exportArtifact(first.runId, outputRef)).content.toString(
				"utf8",
			),
		).toBe("done");
		expect((await client.status(first.runId)).status).toBe("completed");
		expect((await client.logs(first.runId)).events).toHaveLength(1);
		expect(
			(await data.service.runLogs(first.runId, { tail: 1 })).events,
		).toHaveLength(1);
		expect((await data.service.inspectRun(first.runId)).plan.agentPrompt).toBe(
			"worker prompt",
		);
		const page = await data.service.listRuns({
			repositoryRoot: await realpath(data.repository),
			limit: 1,
		});
		expect(page.total).toBe(1);
		expect(page.runs[0]).toMatchObject({
			runId: first.runId,
			agentDisplayName: "Worker",
			status: "completed",
			workspaceMode: "read-only",
		});
		expect((await client.listRuns()).runs).toHaveLength(1);
		expect((await data.service.listRuns({ search: "worker" })).total).toBe(1);
		expect((await data.service.listRuns({ search: "missing" })).total).toBe(0);
		await expect(data.service.listRuns({ cursor: "invalid" })).rejects.toThrow(
			"invalid run list cursor",
		);
		expect(observations).toContain(`${first.runId}:active`);
		expect(observations).toContain(`${first.runId}:completed`);
		unsubscribe();
		expect(
			await (
				await AttemptRecordStore.open(
					path.join(data.root, "state", "attempt-records"),
				)
			).list(first.runId),
		).toHaveLength(1);
		await expect(
			data.service.forOwner({ id: "owner-b" }).status(first.runId),
		).rejects.toThrow("run not found");

		const restarted = await createSubagentService({
			root: path.join(data.root, "state"),
			agentDir: path.join(data.root, "agent"),
			agents: new Map([[data.agent.name, data.agent]]),
			modelRuntime: {} as ModelRuntime,
			capacity: await createVmCapacityManager({
				root: path.join(data.root, "capacity"),
				maxSlots: 2,
			}),
			sandbox: {
				packageVersion: "0.14.0",
				imageSha256: hash,
				mountPolicySha256: hash,
				networkPolicySha256: hash,
				capacityPolicySha256: hash,
				rootfsPolicySha256: hash,
				guestDiskBytes: 2 * 1024 * 1024 * 1024,
			},
			resolveModel: async (model) => model,
		});
		const restartedClient = restarted.forOwner({ id: "owner-a" });
		expect((await restartedClient.status(first.runId)).status).toBe(
			"completed",
		);
		expect((await restartedClient.findByOperation("operation-1"))?.runId).toBe(
			first.runId,
		);
		expect((await restartedClient.wait(first.runId)).output).toBe("done");
		expect((await restartedClient.release(first.runId)).status).toBe(
			"completed",
		);
		expect((await restartedClient.release(first.runId)).status).toBe(
			"completed",
		);
	});

	it("fails closed when an operation claim has no durable run", async () => {
		const data = await serviceFor("dangling-operation");
		const operations = await OperationIndex.open(
			path.join(data.root, "state", "operations"),
		);
		await operations.claim({
			ownerId: "owner-dangling",
			operationId: "operation-dangling",
			requestSha256: hash,
			runId: "run_dangling",
		});
		const client = data.service.forOwner({ id: "owner-dangling" });
		await expect(client.findByOperation("operation-dangling")).rejects.toThrow(
			"operation claim has no durable run record",
		);
	});

	it("restores persisted handoff metadata after restart", async () => {
		const data = await fixture("handoff-recovery");
		const agent = { ...data.agent, workspaceModes: ["worktree" as const] };
		let expectedHandoffCommit = "";
		data.request.workspace = { mode: "worktree", cwd: data.repository };
		const service = await createSubagentService({
			root: path.join(data.root, "state"),
			agentDir: path.join(data.root, "agent"),
			agents: new Map([[agent.name, agent]]),
			modelRuntime: {} as ModelRuntime,
			capacity: await createVmCapacityManager({
				root: path.join(data.root, "capacity"),
				maxSlots: 1,
			}),
			sandbox: {
				packageVersion: "0.14.0",
				imageSha256: hash,
				mountPolicySha256: hash,
				networkPolicySha256: hash,
				capacityPolicySha256: hash,
				rootfsPolicySha256: hash,
				guestDiskBytes: 2 * 1024 * 1024 * 1024,
			},
			resolveModel: async (model) => model,
			executeAttempt: async (input) => {
				if (!input.worktree) throw new Error("worktree missing");
				expectedHandoffCommit = input.worktree.baselineHead;
				const handoffRef = handoffRefName(
					input.worktree.runId,
					input.worktree.attemptId,
				);
				await execFileAsync(
					"git",
					["update-ref", handoffRef, expectedHandoffCommit],
					{ cwd: input.worktree.repositoryRoot },
				);
				const handoff = {
					...input.worktree,
					handoffCommit: expectedHandoffCommit,
					handoffRef,
				};
				await writeFile(
					input.worktree.recordPath,
					`${JSON.stringify(handoff, null, 2)}\n`,
				);
				const execution = {
					result: {
						...result(input.plan.runId, "completed"),
						workspaceCleanup: "proved" as const,
					},
					output: "handoff",
					sessionFile: undefined,
					handoff,
					structuredOutput: undefined,
					error: undefined,
				};
				await input.journal.append("attempt-completed", {});
				await input.journal.writeSnapshot(execution);
				return execution;
			},
		});
		const ownerId = "owner-handoff";
		const client = service.forOwner({ id: ownerId });
		const preflight = await client.preflight({
			...data.request,
			operationId: "operation-handoff",
		});
		const receipt = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		await client.wait(receipt.runId);
		await service.shutdown();
		const restarted = await createSubagentService({
			root: path.join(data.root, "state"),
			agentDir: path.join(data.root, "agent"),
			agents: new Map(),
			modelRuntime: {} as ModelRuntime,
			capacity: await createVmCapacityManager({
				root: path.join(data.root, "capacity"),
				maxSlots: 1,
			}),
			sandbox: {
				packageVersion: "0.14.0",
				imageSha256: hash,
				mountPolicySha256: hash,
				networkPolicySha256: hash,
				capacityPolicySha256: hash,
				rootfsPolicySha256: hash,
				guestDiskBytes: 2 * 1024 * 1024 * 1024,
			},
			resolveModel: async (model) => model,
		});
		const restartedClient = restarted.forOwner({ id: ownerId });
		expect((await restartedClient.wait(receipt.runId)).handoff).toMatchObject({
			handoffCommit: expectedHandoffCommit,
		});
		await restartedClient.release(receipt.runId);
		await restarted.shutdown();
	});

	it("exports a bounded digest-verified handoff that survives release until pruning", async () => {
		const data = await worktreeServiceFor("handoff-export", async (input) => {
			if (!input.worktree) throw new Error("worktree missing");
			await writeFile(
				path.join(input.worktree.worktreePath, "file.txt"),
				"changed by subagent\n",
			);
			await writeFile(
				path.join(input.worktree.worktreePath, "blob.bin"),
				Buffer.from([0, 255, 1, 254, 10, 13, 0]),
			);
			const handoff = await finalizeWorktreeHandoff(
				input.worktree,
				`feat(subagent): handoff ${input.plan.attemptId}`,
				input.lease,
			);
			const execution = {
				result: {
					...result(input.plan.runId, "completed"),
					workspaceCleanup: "proved" as const,
				},
				output: "handoff",
				sessionFile: undefined,
				handoff,
				structuredOutput: undefined,
				error: undefined,
			};
			await input.journal.append("attempt-completed", {});
			await input.journal.writeSnapshot(execution);
			return execution;
		});
		const client = data.service.forOwner({ id: "owner-handoff-export" });
		const preflight = await client.preflight({
			...data.request,
			operationId: "operation-handoff-export",
		});
		const receipt = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		const completed = await client.wait(receipt.runId);
		const handoff = completed.handoff;
		if (!handoff?.handoffCommit || !handoff.handoffRef) {
			throw new Error("handoff missing");
		}
		expect((await client.listRuns()).runs[0]?.availableActions).toEqual([
			"release-workspace",
			"pin",
			"export-handoff",
		]);
		const first = await client.exportHandoff(receipt.runId);
		const second = await client.exportHandoff(receipt.runId, {
			maxBytes: first.ref.bytes,
		});
		expect(first.ref).toMatchObject({
			runId: receipt.runId,
			attemptId: receipt.attemptId,
			baselineHead: handoff.baselineHead,
			handoffCommit: handoff.handoffCommit,
			format: "git-format-patch",
			bytes: first.content.byteLength,
			mediaType: "application/x-git-format-patch",
		});
		expect(second.ref).toEqual(first.ref);
		expect(second.content.equals(first.content)).toBe(true);
		expect(first.content.toString("utf8")).toContain("GIT binary patch");
		await expect(
			client.exportHandoff(receipt.runId, { maxBytes: first.ref.bytes - 1 }),
		).rejects.toThrow("handoff export exceeds byte limit");
		await expect(
			data.service.forOwner({ id: "owner-other" }).exportHandoff(receipt.runId),
		).rejects.toThrow("run not found");
		const exportedEvents = (await client.logs(receipt.runId)).events.filter(
			(event) => event.type === "handoff-exported",
		);
		expect(exportedEvents).toHaveLength(2);
		expect(exportedEvents[0]?.data).toEqual({ ref: first.ref });
		expect(exportedEvents[1]?.data).toEqual({
			ref: first.ref,
			maxBytes: first.ref.bytes,
		});

		expect((await client.release(receipt.runId)).status).toBe("completed");
		await expect(
			execFileAsync("git", ["rev-parse", "--verify", handoff.branch], {
				cwd: data.repository,
			}),
		).rejects.toBeDefined();
		const refCommit = (
			await execFileAsync(
				"git",
				["show-ref", "--verify", "--hash", handoff.handoffRef],
				{ cwd: data.repository },
			)
		).stdout.trim();
		expect(refCommit).toBe(handoff.handoffCommit);
		const afterRelease = await client.exportHandoff(receipt.runId);
		expect(afterRelease.ref).toEqual(first.ref);
		expect(afterRelease.content.equals(first.content)).toBe(true);

		const dryRun = await data.service.prune({ dryRun: true, maxAgeMs: 0 });
		expect(dryRun.selected.map((run) => run.runId)).toEqual([receipt.runId]);
		expect(
			(
				await execFileAsync(
					"git",
					["show-ref", "--verify", "--hash", handoff.handoffRef],
					{ cwd: data.repository },
				)
			).stdout.trim(),
		).toBe(handoff.handoffCommit);
		const applied = await data.service.prune({ dryRun: false, maxAgeMs: 0 });
		expect(applied.pruned.map((run) => run.runId)).toEqual([receipt.runId]);
		await expect(
			execFileAsync(
				"git",
				["show-ref", "--verify", "--quiet", handoff.handoffRef],
				{ cwd: data.repository },
			),
		).rejects.toBeDefined();
		if (!applied.pruned[0]?.trashPath) throw new Error("trash path missing");
		expect(
			JSON.parse(
				await readFile(
					path.join(applied.pruned[0].trashPath, "manifest.json"),
					"utf8",
				),
			).handoffRefs,
		).toEqual([
			{
				runId: receipt.runId,
				repositoryRoot: handoff.repositoryRoot,
				ref: handoff.handoffRef,
				commit: handoff.handoffCommit,
			},
		]);
		await expect(client.exportHandoff(receipt.runId)).rejects.toThrow(
			"run not found",
		);
		await data.service.shutdown();
	});

	it("exports and releases a cleanup-blocked handoff while this seat holds the lease", async () => {
		const data = await worktreeServiceFor("handoff-blocked", async (input) => {
			if (!input.worktree) throw new Error("worktree missing");
			await writeFile(
				path.join(input.worktree.worktreePath, "file.txt"),
				"blocked handoff\n",
			);
			const handoff = await finalizeWorktreeHandoff(
				input.worktree,
				"feat(subagent): blocked handoff",
				input.lease,
			);
			const execution = {
				result: {
					...result(input.plan.runId, "cleanup-blocked"),
					sandboxCleanup: "blocked" as const,
					workspaceCleanup: "proved" as const,
				},
				output: "",
				sessionFile: undefined,
				handoff,
				structuredOutput: undefined,
				error: "cleanup blocked",
			};
			await input.journal.append("attempt-failed", {});
			await input.journal.writeSnapshot(execution);
			return execution;
		});
		const client = data.service.forOwner({ id: "owner-handoff-blocked" });
		const preflight = await client.preflight({
			...data.request,
			operationId: "operation-handoff-blocked",
		});
		const receipt = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		const blocked = await client.wait(receipt.runId);
		expect(blocked.result.status).toBe("cleanup-blocked");
		expect((await client.listRuns()).runs[0]?.availableActions).toContain(
			"export-handoff",
		);
		await expect(
			acquireRunLease({
				root: path.join(data.root, "state", "leases"),
				runId: receipt.runId,
			}),
		).rejects.toMatchObject({ name: "RunLeaseUnavailableError" });
		const exported = await client.exportHandoff(receipt.runId);
		expect(exported.ref.handoffCommit).toBe(blocked.handoff?.handoffCommit);
		expect((await client.release(receipt.runId)).status).toBe(
			"cleanup-blocked",
		);
		const again = await client.exportHandoff(receipt.runId);
		expect(again.content.equals(exported.content)).toBe(true);
		await expect(
			acquireRunLease({
				root: path.join(data.root, "state", "leases"),
				runId: receipt.runId,
			}),
		).rejects.toMatchObject({ name: "RunLeaseUnavailableError" });
		await data.service.shutdown();
	});

	it("refuses handoff export without a durable terminal handoff", async () => {
		const noChanges = await worktreeServiceFor(
			"handoff-export-none",
			async (input) => {
				if (!input.worktree) throw new Error("worktree missing");
				const handoff = await finalizeWorktreeHandoff(
					input.worktree,
					"feat(subagent): no-op",
					input.lease,
				);
				const execution = {
					result: {
						...result(input.plan.runId, "completed"),
						workspaceCleanup: "proved" as const,
					},
					output: "",
					sessionFile: undefined,
					handoff,
					structuredOutput: undefined,
					error: undefined,
				};
				await input.journal.writeSnapshot(execution);
				return execution;
			},
		);
		const client = noChanges.service.forOwner({ id: "owner-none" });
		const preflight = await client.preflight({
			...noChanges.request,
			operationId: "operation-handoff-none",
		});
		const receipt = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		expect((await client.wait(receipt.runId)).handoff).toBeUndefined();
		expect((await client.listRuns()).runs[0]?.availableActions).not.toContain(
			"export-handoff",
		);
		await expect(client.exportHandoff(receipt.runId)).rejects.toThrow(
			"run has no handoff commit to export",
		);
		await noChanges.service.shutdown();

		const interrupted = await serviceFor(
			"handoff-export-status",
			async (input) => ({
				result: result(input.plan.runId, "interrupted"),
				output: "",
				sessionFile: undefined,
				handoff: undefined,
				structuredOutput: undefined,
				error: "interrupted",
			}),
		);
		const interruptedClient = interrupted.service.forOwner({
			id: "owner-status",
		});
		const interruptedPreflight = await interruptedClient.preflight({
			...interrupted.request,
			operationId: "operation-handoff-status",
		});
		const interruptedReceipt = await interruptedClient.launch(
			interruptedPreflight.preflightId,
			interruptedPreflight.identitySha256,
		);
		await interruptedClient.wait(interruptedReceipt.runId);
		await expect(
			interruptedClient.exportHandoff(interruptedReceipt.runId),
		).rejects.toThrow("run is interrupted");
		await interrupted.service.shutdown();
	});

	it("keeps execution dependencies lazy for metadata inspection", async () => {
		const data = await fixture("lazy-metadata");
		let loads = 0;
		const service = await createSubagentService({
			root: path.join(data.root, "state"),
			agentDir: path.join(data.root, "agent"),
			agents: new Map([[data.agent.name, data.agent]]),
			resolveModel: async (model) => model,
			async loadExecution() {
				loads++;
				return {
					modelRuntime: {} as ModelRuntime,
					capacity: await createVmCapacityManager({
						root: path.join(data.root, "capacity"),
						maxSlots: 1,
					}),
					sandbox: {
						packageVersion: "0.14.0",
						imageSha256: hash,
						mountPolicySha256: hash,
						networkPolicySha256: hash,
						capacityPolicySha256: hash,
						rootfsPolicySha256: hash,
						guestDiskBytes: 2 * 1024 * 1024 * 1024,
					},
				};
			},
		});
		expect((await service.listRuns()).runs).toEqual([]);
		expect(loads).toBe(0);
		await service.forOwner({ id: "owner-lazy" }).preflight(data.request);
		expect(loads).toBe(1);
	});

	it("rejects workspace drift after preflight", async () => {
		const data = await serviceFor("drift", async (input) => ({
			result: result(input.plan.runId, "completed"),
			output: "unused",
			sessionFile: undefined,
			handoff: undefined,
			structuredOutput: undefined,
			error: undefined,
		}));
		const client = data.service.forOwner({ id: "owner-a" });
		const preflight = await client.preflight(data.request);
		await writeFile(path.join(data.repository, "file.txt"), "changed\n");
		await expect(
			client.launch(preflight.preflightId, preflight.identitySha256),
		).rejects.toThrow("workspace changed after preflight");
	});

	it("pins and prunes complete owner-bound run graphs", async () => {
		const data = await serviceFor("retention", async (input) => {
			await input.journal.append("attempt-completed", { status: "completed" });
			const execution = {
				result: result(input.plan.runId, "completed"),
				output: "done",
				sessionFile: undefined,
				handoff: undefined,
				structuredOutput: undefined,
				error: undefined,
			};
			await input.journal.writeSnapshot(execution);
			return execution;
		});
		const client = data.service.forOwner({ id: "owner-retention" });
		const preflight = await client.preflight({
			...data.request,
			operationId: "operation-retention",
		});
		const receipt = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		await client.wait(receipt.runId);
		await client.pin(receipt.runId, "keep for review");
		const protectedReport = await data.service.prune({
			dryRun: false,
			maxAgeMs: 0,
		});
		expect(
			protectedReport.protected.find((run) => run.runId === receipt.runId)
				?.reasons,
		).toContain("pinned");
		expect(await client.unpin(receipt.runId)).toBe(true);
		const pruned = await data.service.prune({ dryRun: false, maxAgeMs: 0 });
		expect(pruned.pruned.map((run) => run.runId)).toContain(receipt.runId);
		await expect(client.status(receipt.runId)).rejects.toThrow("run not found");
	});

	it("projects explicit global context files into attempts", async () => {
		let observedContext = "";
		const data = await serviceFor("context-files", async (input) => {
			observedContext = JSON.stringify(input.contextFiles);
			return {
				result: result(input.plan.runId, "completed"),
				output: "done",
				sessionFile: undefined,
				handoff: undefined,
				structuredOutput: undefined,
				error: undefined,
			};
		});
		await writeFile(
			path.join(data.root, "agent", "AGENTS.md"),
			"SERVICE_CONTEXT_MARKER\n",
		);
		const client = data.service.forOwner({ id: "owner-context" });
		const preflight = await client.preflight({
			...data.request,
			operationId: "operation-context",
			contextScopes: ["global"],
		});
		expect(preflight.launchPlan.contextScopes).toEqual(["global"]);
		expect(
			preflight.launchPlan.resources.some(
				(resource) => resource.kind === "context",
			),
		).toBe(true);
		const receipt = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		await client.wait(receipt.runId);
		expect(observedContext).toContain("SERVICE_CONTEXT_MARKER");
	});

	it("projects an authorized parent session for fork context", async () => {
		let observedFork = "";
		const data = await serviceFor("fork", async (input) => {
			observedFork = JSON.stringify(input.forkContext?.messages ?? []);
			return {
				result: result(input.plan.runId, "completed"),
				output: "done",
				sessionFile: undefined,
				handoff: undefined,
				structuredOutput: undefined,
				error: undefined,
			};
		});
		const parent = SessionManager.create(
			data.repository,
			path.join(data.root, "parent-sessions"),
		);
		parent.appendMessage({
			role: "user",
			content: [{ type: "text", text: "SERVICE_PARENT_MARKER" }],
			timestamp: Date.now(),
		});
		const parentSessionFile = parent.getSessionFile();
		const parentHeader = parent.getHeader();
		if (!parentSessionFile || !parentHeader) {
			throw new Error("parent session file missing");
		}
		await writeFile(
			parentSessionFile,
			`${[parentHeader, ...parent.getEntries()]
				.map((entry) => JSON.stringify(entry))
				.join("\n")}\n`,
		);
		const client = data.service.forOwner({
			id: "owner-fork",
			parentSessionId: parent.getSessionId(),
			parentSessionFile,
		});
		const preflight = await client.preflight({
			...data.request,
			operationId: "operation-fork",
			contextMode: "fork",
		});
		expect(preflight.launchPlan.forkContext?.messageIds).toHaveLength(1);
		const receipt = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		await client.wait(receipt.runId);
		expect(observedFork).toContain("SERVICE_PARENT_MARKER");
	});

	it("delivers ordered idempotent steering and follow-up controls", async () => {
		const delivered: string[] = [];
		let finish = () => {};
		const data = await serviceFor("controls", async (input) => {
			input.registerControl?.({
				async steer(text) {
					delivered.push(`steer:${text}`);
				},
				async followUp(text) {
					delivered.push(`follow:${text}`);
				},
			});
			await new Promise<void>((resolve) => {
				finish = resolve;
			});
			input.registerControl?.(undefined);
			return {
				result: result(input.plan.runId, "completed"),
				output: "done",
				sessionFile: undefined,
				handoff: undefined,
				structuredOutput: undefined,
				error: undefined,
			};
		});
		const client = data.service.forOwner({ id: "owner-a" });
		const preflight = await client.preflight(data.request);
		const receipt = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		expect((await client.listRuns()).runs[0]?.controllable).toBe(true);
		expect(
			await client.steer(receipt.runId, {
				operationId: "control-steer",
				text: "focus",
			}),
		).toMatchObject({ state: "accepted-by-session" });
		expect(
			await client.followUp(receipt.runId, {
				operationId: "control-follow",
				text: "summarize",
			}),
		).toMatchObject({ state: "accepted-by-session" });
		await client.steer(receipt.runId, {
			operationId: "control-steer",
			text: "focus",
		});
		expect(delivered).toEqual(["steer:focus", "follow:summarize"]);
		finish();
		await client.wait(receipt.runId);
		expect((await client.listRuns()).runs[0]?.controllable).toBe(false);
		expect(
			await client.steer(receipt.runId, {
				operationId: "control-missed",
				text: "late",
			}),
		).toMatchObject({ state: "missed" });
	});

	it("retries a recovered dynamic agent with remaining budgets", async () => {
		const data = await serviceFor("retry", async (input) => {
			const execution = {
				result: result(input.plan.runId, "failed"),
				output: "failed",
				sessionFile: undefined,
				handoff: undefined,
				structuredOutput: undefined,
				error: "transient",
			};
			await input.journal.append("attempt-failed", { status: "failed" });
			await input.journal.writeSnapshot(execution);
			return execution;
		});
		const client = data.service.forOwner({ id: "owner-a" });
		const preflight = await client.preflight(data.request);
		const initial = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		expect((await client.wait(initial.runId)).result.status).toBe("failed");
		await data.service.shutdown();
		let retryRuntimeMs = 0;
		const restarted = await createSubagentService({
			root: path.join(data.root, "state"),
			agentDir: path.join(data.root, "agent"),
			agents: new Map(),
			modelRuntime: {} as ModelRuntime,
			capacity: await createVmCapacityManager({
				root: path.join(data.root, "capacity"),
				maxSlots: 2,
			}),
			sandbox: {
				packageVersion: "0.14.0",
				imageSha256: hash,
				mountPolicySha256: hash,
				networkPolicySha256: hash,
				capacityPolicySha256: hash,
				rootfsPolicySha256: hash,
				guestDiskBytes: 2 * 1024 * 1024 * 1024,
			},
			resolveModel: async (model) => model,
			executeAttempt: async (input) => {
				retryRuntimeMs = input.plan.limits.cumulativeRuntimeMs;
				return {
					result: result(input.plan.runId, "completed"),
					output: input.agent.prompt,
					sessionFile: undefined,
					handoff: undefined,
					structuredOutput: undefined,
					error: undefined,
				};
			},
		});
		const restartedClient = restarted.forOwner({ id: "owner-a" });
		const retry = await restartedClient.retry(initial.runId);
		expect(retry.attemptId).not.toBe(initial.attemptId);
		expect((await restartedClient.wait(initial.runId)).output).toBe(
			"worker prompt",
		);
		expect(retryRuntimeMs).toBe(data.request.limits.cumulativeRuntimeMs - 100);
		const history = await (
			await AttemptRecordStore.open(
				path.join(data.root, "state", "attempt-records"),
			)
		).list(initial.runId);
		expect(history.map((attempt) => attempt.kind)).toEqual([
			"initial",
			"retry",
		]);
		expect(history[1]?.parentAttemptId).toBe(initial.attemptId);
	});

	it("enforces exponential backoff for transient failures", async () => {
		const data = await serviceFor("retry-backoff", async (input) => {
			const execution = {
				result: {
					...result(input.plan.runId, "failed"),
					failure: {
						code: "provider-transient" as const,
						origin: "provider" as const,
						retry: "backoff" as const,
						message: "status 429 rate limit",
						guidance: "wait before retry",
						retryAfterMs: 300_000,
					},
				},
				output: "failed",
				sessionFile: undefined,
				handoff: undefined,
				structuredOutput: undefined,
				error: "status 429 rate limit",
			};
			await input.journal.append("attempt-failed", { status: "failed" });
			await input.journal.writeSnapshot(execution);
			return execution;
		});
		const client = data.service.forOwner({ id: "owner-backoff" });
		const preflight = await client.preflight({
			...data.request,
			operationId: "operation-backoff",
		});
		const receipt = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		await client.wait(receipt.runId);
		await expect(client.retry(receipt.runId)).rejects.toBeInstanceOf(
			RetryBackoffError,
		);
		const summary = (await client.listRuns()).runs[0];
		expect(summary?.retryable).toBe(true);
		expect(summary?.retryAt).toBeDefined();
	});

	it.each([
		{ code: "seat-interruption" as const, resumes: 0, allowed: true },
		{ code: "unknown" as const, resumes: 1, allowed: true },
		{ code: "unknown" as const, resumes: 0, allowed: false },
	])(
		"resumes after $code with $resumes resumes left: $allowed",
		async ({ code, resumes, allowed }) => {
			let attempts = 0;
			let resumedRuntimeMs = 0;
			let retainedSession = "";
			let dataRoot = "";
			const data = await serviceFor(
				`resume-${code}-${resumes}`,
				async (input) => {
					attempts++;
					if (attempts === 2)
						resumedRuntimeMs = input.plan.limits.cumulativeRuntimeMs;
					if (attempts === 1) {
						const manager = SessionManager.create(
							"/workspace",
							path.join(dataRoot, "state", "sessions", "retained"),
						);
						manager.appendMessage({
							role: "user",
							content: [{ type: "text", text: "resume fixture" }],
							timestamp: Date.now(),
						});
						const header = manager.getHeader();
						retainedSession = manager.getSessionFile() ?? "";
						if (!header || !retainedSession) {
							throw new Error("retained session fixture missing");
						}
						await writeFile(
							retainedSession,
							`${[header, ...manager.getEntries()]
								.map((entry) => JSON.stringify(entry))
								.join("\n")}\n`,
						);
						await input.journal.append("session-started", {
							sessionId: manager.getSessionId(),
							sessionFile: retainedSession,
						});
					}
					return {
						result:
							attempts === 1
								? {
										...result(input.plan.runId, "interrupted"),
										failure: {
											code,
											origin: "service" as const,
											retry: "resume" as const,
											message: "interrupted",
											guidance: "resume",
										},
									}
								: result(input.plan.runId, "completed"),
						output: "",
						sessionFile:
							attempts === 1 ? retainedSession : input.resumeSessionFile,
						handoff: undefined,
						structuredOutput: undefined,
						error: attempts === 1 ? "interrupted" : undefined,
					};
				},
			);
			dataRoot = data.root;
			const client = data.service.forOwner({ id: "owner-a" });
			const preflight = await client.preflight({
				...data.request,
				limits: { ...data.request.limits, retries: 0, resumes },
			});
			const initial = await client.launch(
				preflight.preflightId,
				preflight.identitySha256,
			);
			expect((await client.wait(initial.runId)).result.status).toBe(
				"interrupted",
			);
			expect((await client.listRuns()).runs[0]?.resumable).toBe(allowed);
			if (!allowed) {
				await expect(client.resume(initial.runId)).rejects.toThrow(
					"resume budget exhausted",
				);
				return;
			}
			const resumed = await client.resume(initial.runId);
			expect(resumed.attemptId).not.toBe(initial.attemptId);
			expect((await client.wait(initial.runId)).result.status).toBe(
				"completed",
			);
			const history = await (
				await AttemptRecordStore.open(
					path.join(data.root, "state", "attempt-records"),
				)
			).list(initial.runId);
			expect(history.map((attempt) => attempt.kind)).toEqual([
				"initial",
				"resume",
			]);
			expect(resumedRuntimeMs).toBe(
				data.request.limits.cumulativeRuntimeMs - 100,
			);
		},
	);

	it("abandons an interrupted run and removes recovery authority", async () => {
		const data = await serviceFor("abandon", async (input) => ({
			result: result(input.plan.runId, "interrupted"),
			output: "partial output",
			sessionFile: "/retained/session.jsonl",
			handoff: undefined,
			structuredOutput: { partial: true },
			error: "interrupted",
		}));
		const client = data.service.forOwner({ id: "owner-abandon" });
		const preflight = await client.preflight({
			...data.request,
			operationId: "operation-abandon",
		});
		const receipt = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		expect((await client.wait(receipt.runId)).result.status).toBe(
			"interrupted",
		);
		const before = (await client.listRuns()).runs[0];
		expect(before?.availableActions).toContain("abandon");
		const abandoned = await client.abandon(receipt.runId);
		expect(abandoned.status).toBe("abandoned");
		const terminal = await client.wait(receipt.runId);
		expect(terminal).toMatchObject({
			result: {
				status: "abandoned",
				failure: {
					code: "operator-abandoned",
					origin: "operator",
					retry: "never",
				},
			},
			output: "",
			sessionFile: undefined,
			structuredOutput: undefined,
		});
		await expect(client.resume(receipt.runId)).rejects.toThrow(
			"run is not resumable",
		);
		const after = (await client.listRuns()).runs[0];
		expect(after?.requiresAttention).toBe(false);
		expect(after?.availableActions).toEqual(["pin"]);
		expect((await client.logs(receipt.runId)).events.at(-1)?.type).toBe(
			"run-abandoned",
		);
		await data.service.shutdown();
		const restarted = await reopenService(data);
		const recovered = await restarted
			.forOwner({ id: "owner-abandon" })
			.status(receipt.runId);
		expect(recovered.status).toBe("abandoned");
		expect(recovered.result?.sessionFile).toBeUndefined();
	});

	it("abandons an interrupted run that never started a sandbox or session", async () => {
		const data = await serviceFor("abandon-not-started", async (input) => ({
			result: {
				...result(input.plan.runId, "interrupted"),
				sandboxCleanup: "not-needed",
			},
			output: "",
			sessionFile: undefined,
			handoff: undefined,
			structuredOutput: undefined,
			error: "interrupted before sandbox start",
		}));
		const client = data.service.forOwner({ id: "owner-abandon-not-started" });
		const preflight = await client.preflight({
			...data.request,
			operationId: "operation-abandon-not-started",
		});
		const receipt = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		await client.wait(receipt.runId);
		expect((await client.listRuns()).runs[0]?.availableActions).toEqual([
			"abandon",
		]);
		expect((await client.abandon(receipt.runId)).status).toBe("abandoned");
	});

	it("does not abandon cleanup-blocked runs", async () => {
		const data = await serviceFor("abandon-blocked", async (input) => ({
			result: {
				...result(input.plan.runId, "cleanup-blocked"),
				sandboxCleanup: "unknown",
			},
			output: "",
			sessionFile: undefined,
			handoff: undefined,
			structuredOutput: undefined,
			error: "cleanup blocked",
		}));
		const client = data.service.forOwner({ id: "owner-abandon-blocked" });
		const preflight = await client.preflight({
			...data.request,
			operationId: "operation-abandon-blocked",
		});
		const receipt = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		await client.wait(receipt.runId);
		await expect(client.abandon(receipt.runId)).rejects.toThrow(
			"only an interrupted run",
		);
		expect((await client.listRuns()).runs[0]?.availableActions).toEqual([
			"reconcile",
		]);
	});

	it("mounts a read-only attempt at its hand-off and reconciles a stale snapshot", async () => {
		let observed: { content: string; snapshot: boolean } | undefined;
		const data = await serviceFor("read-only-start-at", async (input) => {
			observed = {
				content: await readFile(
					path.join(input.workspacePath, "file.txt"),
					"utf8",
				),
				snapshot: input.snapshot !== undefined,
			};
			if (input.snapshot) {
				await removeReadOnlySnapshot(input.snapshot, input.lease);
			}
			const execution = {
				result: {
					...result(input.plan.runId, "completed"),
					workspaceCleanup: "proved" as const,
				},
				output: "verified",
				sessionFile: undefined,
				handoff: undefined,
				structuredOutput: undefined,
				error: undefined,
			};
			await input.journal.append("attempt-completed", {});
			await input.journal.writeSnapshot(execution);
			return execution;
		});
		const repositoryGit = (...args: string[]) =>
			execFileAsync("git", args, { cwd: data.repository }).then((output) =>
				output.stdout.trim(),
			);
		await writeFile(path.join(data.repository, "file.txt"), "handoff\n");
		await repositoryGit("commit", "--quiet", "-am", "handoff");
		const startAt = await repositoryGit("rev-parse", "HEAD");
		await repositoryGit("reset", "--quiet", "--hard", "HEAD~1");
		await repositoryGit(
			"update-ref",
			"refs/pi-subagent/handoffs/run_prior/attempt_prior",
			startAt,
		);
		const request: SubagentRequest = {
			...data.request,
			workspace: { mode: "read-only", cwd: data.repository, startAt },
		};
		const ownerId = "owner-start-at";
		const client = data.service.forOwner({ id: ownerId });
		const preflight = await client.preflight({
			...request,
			operationId: "operation-start-at",
		});
		expect(preflight.launchPlan.workspace.startAt).toBe(startAt);
		const receipt = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		expect((await client.wait(receipt.runId)).result.status).toBe("completed");
		expect(observed).toEqual({ content: "handoff\n", snapshot: true });
		const workspaceRoot = path.join(data.root, "state", "workspace");
		expect(await listRunSnapshots(workspaceRoot, receipt.runId)).toEqual([]);
		expect(await repositoryGit("worktree", "list")).not.toContain("snapshots");

		const stale = await client.preflight({
			...request,
			operationId: "operation-start-at-stale",
		});
		const stateRoot = path.join(data.root, "state");
		const workspace = await preflightWorkspace(request.workspace);
		await (
			await RunRecordStore.open(path.join(stateRoot, "run-records"))
		).create(ownerId, stale.launchPlan, workspace);
		const lease = await acquireRunLease({
			root: path.join(stateRoot, "leases"),
			runId: stale.launchPlan.runId,
		});
		const journal = await RunJournal.open(
			path.join(stateRoot, "runs"),
			stale.launchPlan.runId,
			lease,
		);
		await journal.append("attempt-starting", {});
		const leftover = await createReadOnlySnapshot({
			root: workspaceRoot,
			runId: stale.launchPlan.runId,
			attemptId: stale.launchPlan.attemptId,
			workspace,
			lease,
		});
		await lease.release();
		const restarted = await reopenService(data);
		const restartedClient = restarted.forOwner({ id: ownerId });
		const blocked = await restartedClient.status(stale.launchPlan.runId);
		expect(blocked.status).toBe("cleanup-blocked");
		expect(blocked.result?.result.workspaceCleanup).toBe("unknown");
		const reconciled = await restartedClient.reconcile(stale.launchPlan.runId);
		expect(reconciled.sandboxProcess).toBe("not-started");
		expect(reconciled.workspace).toBe("absent");
		expect(reconciled.run.status).toBe("failed");
		expect(
			await listRunSnapshots(workspaceRoot, stale.launchPlan.runId),
		).toEqual([]);
		await expect(
			readFile(path.join(leftover.snapshotPath, "file.txt")),
		).rejects.toMatchObject({ code: "ENOENT" });
		expect(await repositoryGit("worktree", "list")).not.toContain("snapshots");
		await restarted.shutdown();
	});

	it("reconciles a stale pre-terminal run conservatively", async () => {
		const data = await serviceFor("reconcile");
		const ownerId = "owner-a";
		const preflight = await data.service
			.forOwner({ id: ownerId })
			.preflight(data.request);
		const stateRoot = path.join(data.root, "state");
		const records = await RunRecordStore.open(
			path.join(stateRoot, "run-records"),
		);
		await records.create(
			ownerId,
			preflight.launchPlan,
			await preflightWorkspace(data.request.workspace),
		);
		const lease = await acquireRunLease({
			root: path.join(stateRoot, "leases"),
			runId: preflight.launchPlan.runId,
		});
		const journal = await RunJournal.open(
			path.join(stateRoot, "runs"),
			preflight.launchPlan.runId,
			lease,
		);
		await journal.append("attempt-starting", {});
		await lease.release();

		const restarted = await createSubagentService({
			root: stateRoot,
			agentDir: path.join(data.root, "agent"),
			agents: new Map([[data.agent.name, data.agent]]),
			modelRuntime: {} as ModelRuntime,
			capacity: await createVmCapacityManager({
				root: path.join(data.root, "capacity"),
				maxSlots: 2,
			}),
			sandbox: {
				packageVersion: "0.14.0",
				imageSha256: hash,
				mountPolicySha256: hash,
				networkPolicySha256: hash,
				capacityPolicySha256: hash,
				rootfsPolicySha256: hash,
				guestDiskBytes: 2 * 1024 * 1024 * 1024,
			},
			resolveModel: async (model) => model,
		});
		const client = restarted.forOwner({ id: ownerId });
		expect((await client.status(preflight.launchPlan.runId)).status).toBe(
			"cleanup-blocked",
		);
		const reconciled = await client.reconcile(preflight.launchPlan.runId);
		expect(reconciled.sandboxProcess).toBe("not-started");
		expect(reconciled.workspace).toBe("not-needed");
		expect(reconciled.run.status).toBe("failed");
	});

	it("recovers an exactly matched retained session during reconciliation", async () => {
		const data = await serviceFor("session-evidence");
		const ownerId = "owner-session-evidence";
		const preflight = await data.service.forOwner({ id: ownerId }).preflight({
			...data.request,
			operationId: "operation-session-evidence",
		});
		const stateRoot = path.join(data.root, "state");
		await (
			await RunRecordStore.open(path.join(stateRoot, "run-records"))
		).create(
			ownerId,
			preflight.launchPlan,
			await preflightWorkspace(data.request.workspace),
		);
		const manager = SessionManager.create(
			"/workspace",
			path.join(stateRoot, "sessions", preflight.launchPlan.attemptId),
		);
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "session evidence" }],
			timestamp: Date.now(),
		});
		const header = manager.getHeader();
		const sessionFile = manager.getSessionFile();
		if (!header || !sessionFile) throw new Error("session evidence missing");
		await writeFile(
			sessionFile,
			`${[header, ...manager.getEntries()]
				.map((entry) => JSON.stringify(entry))
				.join("\n")}\n`,
		);
		const lease = await acquireRunLease({
			root: path.join(stateRoot, "leases"),
			runId: preflight.launchPlan.runId,
		});
		const journal = await RunJournal.open(
			path.join(stateRoot, "runs"),
			preflight.launchPlan.runId,
			lease,
		);
		await journal.append("session-started", {
			sessionId: manager.getSessionId(),
			sessionFile,
		});
		await lease.release();
		await data.service.shutdown();
		const restarted = await createSubagentService({
			root: stateRoot,
			agentDir: path.join(data.root, "agent"),
			agents: new Map([[data.agent.name, data.agent]]),
			modelRuntime: {} as ModelRuntime,
			capacity: await createVmCapacityManager({
				root: path.join(data.root, "capacity"),
				maxSlots: 2,
			}),
			sandbox: {
				packageVersion: "0.14.0",
				imageSha256: hash,
				mountPolicySha256: hash,
				networkPolicySha256: hash,
				capacityPolicySha256: hash,
				rootfsPolicySha256: hash,
				guestDiskBytes: 2 * 1024 * 1024 * 1024,
			},
			resolveModel: async (model) => model,
		});
		const reconciled = await restarted
			.forOwner({ id: ownerId })
			.reconcile(preflight.launchPlan.runId);
		expect(reconciled.run.status).toBe("interrupted");
		expect(reconciled.run.result?.sessionFile).toBe(
			await realpath(sessionFile),
		);
		expect(reconciled.run.result?.result.failure).toMatchObject({
			code: "seat-interruption",
			retry: "resume",
		});
	});

	it("terminates only an exactly matched stale QEMU identity", async () => {
		for (const matching of [true, false]) {
			const data = await serviceFor(`process-identity-${matching}`);
			const ownerId = `owner-process-${matching}`;
			const preflight = await data.service.forOwner({ id: ownerId }).preflight({
				...data.request,
				operationId: `operation-process-${matching}`,
			});
			const stateRoot = path.join(data.root, "state");
			await (
				await RunRecordStore.open(path.join(stateRoot, "run-records"))
			).create(
				ownerId,
				preflight.launchPlan,
				await preflightWorkspace(data.request.workspace),
			);
			const lease = await acquireRunLease({
				root: path.join(stateRoot, "leases"),
				runId: preflight.launchPlan.runId,
			});
			const journal = await RunJournal.open(
				path.join(stateRoot, "runs"),
				preflight.launchPlan.runId,
				lease,
			);
			const recordedIdentity = {
				pid: 42_424,
				startedAtMs: 123_000,
				commandSha256: "b".repeat(64),
			};
			await journal.append("sandbox-started", {
				hostPid: recordedIdentity.pid,
				hostProcessIdentity: recordedIdentity,
			});
			await lease.release();
			await data.service.shutdown();
			let terminated = 0;
			const restarted = await createSubagentService({
				root: stateRoot,
				agentDir: path.join(data.root, "agent"),
				agents: new Map([[data.agent.name, data.agent]]),
				modelRuntime: {} as ModelRuntime,
				capacity: await createVmCapacityManager({
					root: path.join(data.root, "capacity"),
					maxSlots: 2,
				}),
				sandbox: {
					packageVersion: "0.14.0",
					imageSha256: hash,
					mountPolicySha256: hash,
					networkPolicySha256: hash,
					capacityPolicySha256: hash,
					rootfsPolicySha256: hash,
					guestDiskBytes: 2 * 1024 * 1024 * 1024,
				},
				resolveModel: async (model) => model,
				processController: {
					observe: async () => ({
						state: "present" as const,
						identity: matching
							? recordedIdentity
							: { ...recordedIdentity, startedAtMs: 124_000 },
					}),
					terminate: async () => {
						terminated++;
						return "absent" as const;
					},
				},
			});
			const reconciled = await restarted
				.forOwner({ id: ownerId })
				.reconcile(preflight.launchPlan.runId);
			expect(reconciled.sandboxProcess).toBe(matching ? "absent" : "unknown");
			expect(reconciled.run.status).toBe(
				matching ? "failed" : "cleanup-blocked",
			);
			expect(terminated).toBe(matching ? 1 : 0);
		}
	});

	it("preserves resumability when the owning seat shuts down", async () => {
		let observedReason: unknown;
		const data = await serviceFor(
			"seat-shutdown",
			(input) =>
				new Promise((resolve) => {
					input.signal?.addEventListener(
						"abort",
						() => {
							observedReason = input.signal?.reason;
							resolve({
								result: result(input.plan.runId, "interrupted"),
								output: "interrupted",
								sessionFile: "/retained-session.jsonl",
								handoff: undefined,
								structuredOutput: undefined,
								error: "seat shutdown",
							});
						},
						{ once: true },
					);
				}),
		);
		const client = data.service.forOwner({ id: "owner-seat" });
		const preflight = await client.preflight({
			...data.request,
			operationId: "operation-seat-shutdown",
		});
		const receipt = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		await data.service.shutdown();
		expect(observedReason).toBe("seat-shutdown");
		expect((await client.status(receipt.runId)).status).toBe("interrupted");
	});

	it("interrupts an active attempt", async () => {
		let observedReason: unknown;
		const data = await serviceFor("interrupt", async (input) => {
			await new Promise<void>((resolve) => {
				if (input.signal?.aborted) resolve();
				else
					input.signal?.addEventListener("abort", () => resolve(), {
						once: true,
					});
			});
			observedReason = input.signal?.reason;
			return {
				result: result(input.plan.runId, "cancelled"),
				output: "",
				sessionFile: undefined,
				handoff: undefined,
				structuredOutput: undefined,
				error: "cancelled",
			};
		});
		const client = data.service.forOwner({ id: "owner-a" });
		const preflight = await client.preflight(data.request);
		const receipt = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		expect((await client.interrupt(receipt.runId)).status).toBe("stopping");
		expect((await client.wait(receipt.runId)).result.status).toBe("cancelled");
		expect(observedReason).toBe("caller-interrupt");
	});
});

/** A valid agent definition file, the shape `discoverAgents` parses. */
function agentDefinition(name: string, prompt: string): string {
	return `---
name: ${name}
model:
  provider: github-copilot
  id: gpt-5.6-luna
  thinking: low
tools: [read]
preloadSkills: []
contextScopes: []
workspaceModes: [read-only]
limits:
  cumulativeRuntimeMs: 60000
  attemptTimeoutMs: 30000
  totalTokens: 100000
  cost: 10
  outputBytes: 1048576
  workspaceWriteBytes: 0
  retries: 1
  resumes: 1
---
${prompt}
`;
}

describe("request-supplied agent roots", () => {
	async function rootWith(
		data: Awaited<ReturnType<typeof serviceFor>>,
		files: Record<string, string>,
		name = "package-agents",
	): Promise<string> {
		const directory = path.join(data.root, name);
		await mkdir(directory, { recursive: true });
		for (const [name, prompt] of Object.entries(files)) {
			await writeFile(
				path.join(directory, `${name}.md`),
				agentDefinition(name, prompt),
			);
		}
		return directory;
	}

	it("resolves and launches a definition the service does not discover", async () => {
		const data = await serviceFor("agent-roots", async (input) => ({
			result: result(input.plan.runId, "completed"),
			output: "done",
			sessionFile: undefined,
			handoff: undefined,
			structuredOutput: undefined,
			error: undefined,
		}));
		const directory = await rootWith(data, { shipped: "shipped prompt" });
		const client = data.service.forOwner({ id: "owner-roots" });
		const preflight = await client.preflight({
			...data.request,
			agent: "shipped",
			agentRoots: [directory],
		});
		expect(preflight.launchPlan).toMatchObject({
			agent: "shipped",
			agentPrompt: "shipped prompt",
			agentScope: "package",
			agentSource: await realpath(path.join(directory, "shipped.md")),
		});
		const receipt = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		expect((await client.wait(receipt.runId)).result.status).toBe("completed");
		await data.service.shutdown();
	});

	it("keeps a supplied root ahead of the service's own definition", async () => {
		const data = await serviceFor("agent-roots-precedence");
		const directory = await rootWith(data, { worker: "package prompt" });
		const client = data.service.forOwner({ id: "owner-roots-precedence" });
		const preflight = await client.preflight({
			...data.request,
			agentRoots: [directory],
		});
		expect(preflight.launchPlan).toMatchObject({
			agent: "worker",
			agentPrompt: "package prompt",
			agentScope: "package",
			agentSource: await realpath(path.join(directory, "worker.md")),
		});
		await data.service.shutdown();
	});

	it("resolves a name only discovery defines while roots are supplied", async () => {
		const data = await serviceFor("agent-roots-discovery-fill");
		const directory = await rootWith(data, { shipped: "shipped prompt" });
		const client = data.service.forOwner({ id: "owner-roots-fill" });
		const preflight = await client.preflight({
			...data.request,
			agentRoots: [directory],
		});
		expect(preflight.launchPlan).toMatchObject({
			agent: "worker",
			agentPrompt: "worker prompt",
			agentScope: "global",
			agentSource: data.agent.source,
		});
		await data.service.shutdown();
	});

	it("uses the root's ceiling when a narrower project agent shares the name", async () => {
		const data = await serviceFor(
			"agent-roots-shadow",
			undefined,
			[],
			undefined,
			async (fixtureData) => {
				const file = path.join(fixtureData.root, "stale-implementer.md");
				await writeFile(file, "stale project prompt\n");
				const digest = await digestFileResource(file);
				return [
					{
						...fixtureData.agent,
						name: "implementer",
						displayName: "Implementer",
						source: digest.canonicalPath,
						sha256: digest.sha256,
						tools: [],
						prompt: "stale project prompt",
						scope: "project" as const,
					},
				];
			},
		);
		const directory = await rootWith(data, {
			implementer: "shipped implementer prompt",
		});
		const client = data.service.forOwner({ id: "owner-roots-shadow" });
		await expect(
			client.preflight({ ...data.request, agent: "implementer" }),
		).rejects.toThrow("tool exceeds ceiling: read");
		const digest = await digestFileResource(
			path.join(directory, "implementer.md"),
		);
		const preflight = await client.preflight({
			...data.request,
			agent: "implementer",
			agentRoots: [directory],
		});
		expect(preflight.launchPlan).toMatchObject({
			agent: "implementer",
			agentPrompt: "shipped implementer prompt",
			agentScope: "package",
			agentSource: digest.canonicalPath,
			tools: ["read"],
		});
		expect(preflight.launchPlan.resources).toContainEqual({
			kind: "agent",
			name: "implementer",
			source: digest.canonicalPath,
			sha256: digest.sha256,
		});
		await data.service.shutdown();
	});

	it("reads several roots as one package source set", async () => {
		const data = await serviceFor("agent-roots-order");
		const first = await rootWith(data, { alpha: "alpha prompt" }, "first-root");
		const second = await rootWith(data, { beta: "beta prompt" }, "second-root");
		const clash = await rootWith(
			data,
			{ alpha: "other alpha prompt" },
			"clash-root",
		);
		const client = data.service.forOwner({ id: "owner-roots-order" });
		expect(
			(
				await client.preflight({
					...data.request,
					agent: "alpha",
					agentRoots: [first, second],
				})
			).launchPlan,
		).toMatchObject({ agent: "alpha", agentPrompt: "alpha prompt" });
		expect(
			(
				await client.preflight({
					...data.request,
					agent: "beta",
					agentRoots: [first, second],
				})
			).launchPlan,
		).toMatchObject({ agent: "beta", agentPrompt: "beta prompt" });
		await expect(
			client.preflight({
				...data.request,
				agent: "alpha",
				agentRoots: [first, clash],
			}),
		).rejects.toThrow("duplicate agent in scope: package:alpha");
		await data.service.shutdown();
	});

	it("refuses a relative root and still reports an undefined agent", async () => {
		const data = await serviceFor("agent-roots-refusal");
		const directory = await rootWith(data, { shipped: "shipped prompt" });
		const client = data.service.forOwner({ id: "owner-roots-refusal" });
		await expect(
			client.preflight({
				...data.request,
				agent: "shipped",
				agentRoots: ["package-agents"],
			}),
		).rejects.toThrow("agent root must be absolute");
		await expect(
			client.preflight({
				...data.request,
				agent: "missing",
				agentRoots: [directory],
			}),
		).rejects.toThrow("agent not found: missing");
		await expect(
			client.preflight({ ...data.request, agent: "shipped" }),
		).rejects.toThrow("agent not found: shipped");
		await data.service.shutdown();
	});

	it("detects a supplied definition that changed after preflight", async () => {
		const data = await serviceFor("agent-roots-drift");
		const directory = await rootWith(data, { shipped: "shipped prompt" });
		const client = data.service.forOwner({ id: "owner-roots-drift" });
		const preflight = await client.preflight({
			...data.request,
			agent: "shipped",
			agentRoots: [directory],
		});
		await writeFile(
			path.join(directory, "shipped.md"),
			agentDefinition("shipped", "edited prompt"),
		);
		await expect(
			client.launch(preflight.preflightId, preflight.identitySha256),
		).rejects.toThrow("agent changed after preflight");
		await data.service.shutdown();
	});
});

describe("host delegation ceiling", () => {
	it("launches a request that fits the ceiling and records it in the plan", async () => {
		const data = await serviceFor("ceiling-within", async (input) => {
			const execution = {
				result: result(input.plan.runId, "completed"),
				output: "bounded",
				sessionFile: undefined,
				handoff: undefined,
				structuredOutput: undefined,
				error: undefined,
			};
			await input.journal.writeSnapshot(execution);
			return execution;
		});
		const client = data.service.forOwner({ id: "owner-ceiling-within" });
		const preflight = await client.preflight({
			...data.request,
			ceiling: { workspaceModes: ["read-only"], tools: ["read", "grep"] },
		});
		expect(preflight.launchPlan.ceiling).toEqual({
			workspaceModes: ["read-only"],
			tools: ["grep", "read"],
		});
		const receipt = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		const completed = await client.wait(receipt.runId);
		expect(completed.result.status).toBe("completed");
		expect((await data.service.inspectRun(receipt.runId)).plan.ceiling).toEqual(
			{ workspaceModes: ["read-only"], tools: ["grep", "read"] },
		);
		await data.service.shutdown();
	});

	it("records no ceiling and launches unbounded when the host sets none", async () => {
		const data = await serviceFor("ceiling-absent", async (input) => {
			const execution = {
				result: result(input.plan.runId, "completed"),
				output: "unbounded",
				sessionFile: undefined,
				handoff: undefined,
				structuredOutput: undefined,
				error: undefined,
			};
			await input.journal.writeSnapshot(execution);
			return execution;
		});
		const client = data.service.forOwner({ id: "owner-ceiling-absent" });
		const preflight = await client.preflight(data.request);
		expect(preflight.launchPlan.ceiling).toBeUndefined();
		const receipt = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		expect((await client.wait(receipt.runId)).result.status).toBe("completed");
		await data.service.shutdown();
	});

	it("refuses a worktree launch under a read-only ceiling by name", async () => {
		const data = await worktreeServiceFor("ceiling-workspace", async () => {
			throw new Error("attempt must not start");
		});
		const client = data.service.forOwner({ id: "owner-ceiling-workspace" });
		await expect(
			client.preflight({
				...data.request,
				ceiling: { workspaceModes: ["read-only"] },
			}),
		).rejects.toThrow(
			"workspace mode exceeds host ceiling: worktree (host allows read-only)",
		);
		await expect(client.preflight(data.request)).resolves.toMatchObject({
			launchPlan: { workspace: { mode: "worktree" } },
		});
		await data.service.shutdown();
	});

	it("refuses a tool outside the ceiling by name", async () => {
		const data = await serviceFor("ceiling-tool");
		const client = data.service.forOwner({ id: "owner-ceiling-tool" });
		await expect(
			client.preflight({
				...data.request,
				ceiling: { tools: ["grep"] },
			}),
		).rejects.toThrow("tool exceeds host ceiling: read");
		await data.service.shutdown();
	});
});

/**
 * A service whose host may answer what model the session is running on, with a
 * definition whose model fence is stated per test.
 */
async function sessionModelServiceFor(
	name: string,
	events: EventBus,
	allowedModels: string[],
) {
	const data = await fixture(name);
	const agent = { ...data.agent, allowedModels };
	await mkdir(path.join(data.root, "agent"), { recursive: true });
	const service = await createSubagentService({
		root: path.join(data.root, "state"),
		agentDir: path.join(data.root, "agent"),
		agents: new Map([[agent.name, agent]]),
		events,
		modelRuntime: {} as ModelRuntime,
		capacity: await createVmCapacityManager({
			root: path.join(data.root, "capacity"),
			maxSlots: 1,
		}),
		sandbox: {
			packageVersion: "0.14.0",
			imageSha256: hash,
			mountPolicySha256: hash,
			networkPolicySha256: hash,
			capacityPolicySha256: hash,
			rootfsPolicySha256: hash,
			guestDiskBytes: 2 * 1024 * 1024 * 1024,
		},
		resolveModel: async (model) => model,
	});
	return { ...data, agent, service };
}

describe("inherited session model", () => {
	const sessionModel = {
		provider: "github-copilot",
		id: "gpt-5.6-sol",
		thinking: "high" as const,
	};

	it("compiles the host session's model and records it as inherited", async () => {
		const events = createEventBus();
		registerSessionModelProvider(events, () => sessionModel);
		const data = await sessionModelServiceFor("inherit-admitted", events, [
			"inherit",
		]);
		const client = data.service.forOwner({ id: "owner-inherit-admitted" });
		const preflight = await client.preflight({
			...data.request,
			model: "inherit",
		});
		expect(preflight.launchPlan.model).toEqual(sessionModel);
		expect(preflight.launchPlan.modelSource).toBe("inherited");
		expect(verifyLaunchPlanIdentity(preflight.launchPlan)).toBe(true);
		expect(
			verifyLaunchPlanIdentity({
				...preflight.launchPlan,
				model: { ...sessionModel, thinking: "low" },
			}),
		).toBe(false);
		expect(
			verifyLaunchPlanIdentity({
				...preflight.launchPlan,
				modelSource: "request",
			}),
		).toBe(false);
		await data.service.shutdown();
	});

	it("admits any model the host answers with once the template admits inherit", async () => {
		const events = createEventBus();
		let current: ExactModelRequest = sessionModel;
		registerSessionModelProvider(events, () => current);
		const data = await sessionModelServiceFor("inherit-any", events, [
			"inherit",
		]);
		const client = data.service.forOwner({ id: "owner-inherit-any" });
		await expect(
			client.preflight({ ...data.request, model: "inherit" }),
		).resolves.toMatchObject({ launchPlan: { model: sessionModel } });
		current = { provider: "anthropic", id: "opus-5", thinking: "off" };
		await expect(
			client.preflight({
				...data.request,
				operationId: "operation-2",
				model: "inherit",
			}),
		).resolves.toMatchObject({ launchPlan: { model: current } });
		await data.service.shutdown();
	});

	it("refuses an inherited request when no host offers a session model", async () => {
		const bare = await sessionModelServiceFor(
			"inherit-no-provider",
			createEventBus(),
			["inherit"],
		);
		await expect(
			bare.service
				.forOwner({ id: "owner-inherit-no-provider" })
				.preflight({ ...bare.request, model: "inherit" }),
		).rejects.toThrow("model inherit: no session model to inherit");
		await bare.service.shutdown();

		const events = createEventBus();
		registerSessionModelProvider(events, () => undefined);
		const empty = await sessionModelServiceFor("inherit-empty", events, [
			"inherit",
		]);
		await expect(
			empty.service
				.forOwner({ id: "owner-inherit-empty" })
				.preflight({ ...empty.request, model: "inherit" }),
		).rejects.toThrow("model inherit: no session model to inherit");
		await empty.service.shutdown();
	});

	it("refuses an inherited request against a template that does not admit inherit", async () => {
		const events = createEventBus();
		registerSessionModelProvider(events, () => sessionModel);
		const data = await sessionModelServiceFor("inherit-fenced", events, [
			"github-copilot/gpt-5.6-luna:low",
		]);
		await expect(
			data.service
				.forOwner({ id: "owner-inherit-fenced" })
				.preflight({ ...data.request, model: "inherit" }),
		).rejects.toThrow(
			"model exceeds ceiling: github-copilot/gpt-5.6-sol:high (template admits github-copilot/gpt-5.6-luna:low, not inherit)",
		);
		await data.service.shutdown();
	});

	it("leaves an exact request and a template pin as their own sources", async () => {
		const events = createEventBus();
		const provider = vi.fn(() => sessionModel);
		registerSessionModelProvider(events, provider);
		const data = await sessionModelServiceFor("inherit-unchanged", events, [
			"github-copilot/gpt-5.6-luna:low",
			"inherit",
		]);
		const client = data.service.forOwner({ id: "owner-inherit-unchanged" });
		const exact = await client.preflight(data.request);
		expect(exact.launchPlan.model).toEqual(data.agent.defaultModel);
		expect(exact.launchPlan.modelSource).toBe("request");
		const { model: _requested, ...withoutModel } = data.request;
		const pinned = await client.preflight({
			...withoutModel,
			operationId: "operation-2",
		});
		expect(pinned.launchPlan.model).toEqual(data.agent.defaultModel);
		expect(pinned.launchPlan.modelSource).toBe("template");
		expect(provider).not.toHaveBeenCalled();
		await data.service.shutdown();
	});
});

describe("host-admitted model", () => {
	const routed = {
		provider: "anthropic",
		id: "opus-5",
		thinking: "high" as const,
	};

	it("asks the registered host about a model the template hands to it", async () => {
		const events = createEventBus();
		const provider = vi.fn(
			(model: ExactModelRequest) => model.provider === "anthropic",
		);
		registerModelAdmissionProvider(events, provider);
		const data = await sessionModelServiceFor("host-admitted", events, [
			"github-copilot/gpt-5.6-luna:low",
			"host",
		]);
		const client = data.service.forOwner({ id: "owner-host-admitted" });
		const admitted = await client.preflight({ ...data.request, model: routed });
		expect(admitted.launchPlan.model).toEqual(routed);
		expect(admitted.launchPlan.modelAdmission).toBe("host");
		expect(provider).toHaveBeenCalledWith(routed);

		const exact = await client.preflight({
			...data.request,
			operationId: "operation-2",
		});
		expect(exact.launchPlan.modelAdmission).toBe("exact");
		expect(provider).toHaveBeenCalledTimes(1);

		await expect(
			client.preflight({
				...data.request,
				operationId: "operation-3",
				model: { provider: "openai", id: "gpt-6", thinking: "low" },
			}),
		).rejects.toThrow(
			"model exceeds ceiling: openai/gpt-6:low (template admits host, host does not admit it)",
		);
		await data.service.shutdown();
	});

	it("refuses a host-admitted model when no host answers", async () => {
		const data = await sessionModelServiceFor(
			"host-no-provider",
			createEventBus(),
			["host"],
		);
		await expect(
			data.service
				.forOwner({ id: "owner-host-no-provider" })
				.preflight({ ...data.request, model: routed }),
		).rejects.toThrow(
			"model exceeds ceiling: anthropic/opus-5:high (template admits host, no host model admission provider answered)",
		);
		await data.service.shutdown();
	});
});

describe("resume at a hand-off", () => {
	type ExecutorInput = Parameters<
		NonNullable<Parameters<typeof createSubagentService>[0]["executeAttempt"]>
	>[0];
	type Observed = {
		resumeSessionFile?: string;
		resumeMessage?: string;
		worktree?: WorktreeRecord;
		startFiles?: string[];
		captureError?: string;
	};

	const resumeInput: ResumeInput = {
		continueFromHandoff: true,
		message: "Check report: 1 failure.\nFinding: rename second.txt.",
	};

	async function writeSession(root: string, label: string) {
		const manager = SessionManager.create(
			"/workspace",
			path.join(root, "state", "sessions", label),
		);
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "implement" }],
			timestamp: Date.now(),
		});
		const header = manager.getHeader();
		const file = manager.getSessionFile();
		if (!header || !file) throw new Error("session fixture missing");
		await writeFile(
			file,
			`${[header, ...manager.getEntries()]
				.map((entry) => JSON.stringify(entry))
				.join("\n")}\n`,
		);
		return { file, sessionId: manager.getSessionId() };
	}

	/**
	 * The first attempt writes `first.txt` and hands it off from a real session;
	 * every later attempt runs `second` in its worktree and finalizes it.
	 */
	async function continuedService(
		name: string,
		second: (worktree: WorktreeRecord) => Promise<void>,
		options: { firstChanges?: boolean; resumes?: number } = {},
	) {
		const observed: Observed[] = [];
		let dataRoot = "";
		const data = await worktreeServiceFor(
			name,
			async (input: ExecutorInput) => {
				const worktree = input.worktree;
				if (!worktree) throw new Error("worktree missing");
				const seen: Observed = {
					...(input.resumeSessionFile
						? { resumeSessionFile: input.resumeSessionFile }
						: {}),
					...(input.resumeMessage !== undefined
						? { resumeMessage: input.resumeMessage }
						: {}),
					worktree,
					startFiles: (
						await execFileAsync("git", ["ls-files"], {
							cwd: worktree.worktreePath,
						})
					).stdout
						.trim()
						.split("\n"),
				};
				observed.push(seen);
				let sessionFile = input.resumeSessionFile;
				if (!sessionFile) {
					const session = await writeSession(dataRoot, "implementer");
					sessionFile = session.file;
					await input.journal.append("session-started", {
						sessionId: session.sessionId,
						sessionFile,
					});
					if (options.firstChanges !== false) {
						await writeFile(
							path.join(worktree.worktreePath, "first.txt"),
							"1\n",
						);
					}
				} else {
					await second(worktree);
				}
				let handoff: WorktreeRecord | undefined;
				let status: RunResult["status"] = "completed";
				try {
					handoff = await finalizeWorktreeHandoff(
						worktree,
						`feat(subagent): handoff ${input.plan.attemptId}`,
						input.lease,
					);
				} catch (error) {
					seen.captureError = (error as Error).message;
					status = "failed";
				}
				const execution = {
					result: {
						...result(input.plan.runId, status),
						workspaceCleanup:
							status === "completed"
								? ("proved" as const)
								: ("retained" as const),
					},
					output: "done",
					sessionFile,
					handoff,
					structuredOutput: undefined,
					error: status === "failed" ? "capture refused" : undefined,
				};
				await input.journal.writeSnapshot(execution);
				return execution;
			},
		);
		dataRoot = data.root;
		const client = data.service.forOwner({ id: `owner-${name}` });
		const preflight = await client.preflight({
			...data.request,
			operationId: `operation-${name}`,
			limits: {
				...data.request.limits,
				resumes: options.resumes ?? data.request.limits.resumes,
			},
		});
		const initial = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		const first = await client.wait(initial.runId);
		const baselineHead = (
			await execFileAsync("git", ["rev-parse", "HEAD"], {
				cwd: data.repository,
			})
		).stdout.trim();
		return { data, client, initial, first, observed, baselineHead };
	}

	it("continues the session at its hand-off and squashes both changes onto the baseline", async () => {
		const run = await continuedService("resume-change", async (worktree) => {
			await writeFile(path.join(worktree.worktreePath, "second.txt"), "2\n");
		});
		const firstHandoff = run.first.handoff;
		if (!firstHandoff?.handoffCommit) throw new Error("first hand-off missing");
		const resumed = await run.client.resume(run.initial.runId, resumeInput);
		expect(resumed.attemptId).not.toBe(run.initial.attemptId);
		const settled = await run.client.wait(run.initial.runId);
		expect(settled.result.status).toBe("completed");

		const continued = run.observed[1];
		expect(continued?.resumeMessage).toBe(resumeInput.message);
		expect(continued?.resumeSessionFile).toBe(
			await realpath(run.first.sessionFile ?? ""),
		);
		expect(continued?.startFiles).toEqual(["file.txt", "first.txt"]);
		const record = await readWorktreeRecord(
			continued?.worktree?.recordPath ?? "",
		);
		expect(record.attemptId).toBe(resumed.attemptId);
		expect(record.startCommit).toBe(firstHandoff.handoffCommit);
		expect(record.baselineHead).toBe(run.baselineHead);

		const exported = await run.client.exportHandoff(run.initial.runId);
		expect(exported.ref).toMatchObject({
			attemptId: resumed.attemptId,
			baselineHead: run.baselineHead,
		});
		expect(exported.ref.handoffCommit).not.toBe(firstHandoff.handoffCommit);
		const clone = path.join(run.data.root, "clone");
		await execFileAsync("git", [
			"clone",
			"--quiet",
			run.data.repository,
			clone,
		]);
		await execFileAsync("git", ["config", "user.name", "Qualification"], {
			cwd: clone,
		});
		await execFileAsync(
			"git",
			["config", "user.email", "qualification@example.invalid"],
			{ cwd: clone },
		);
		const patch = path.join(run.data.root, "handoff.patch");
		await writeFile(patch, exported.content);
		await execFileAsync("git", ["am", "--quiet", patch], { cwd: clone });
		expect(
			(
				await execFileAsync(
					"git",
					["rev-list", "--count", `${run.baselineHead}..HEAD`],
					{
						cwd: clone,
					},
				)
			).stdout.trim(),
		).toBe("1");
		expect(
			(await execFileAsync("git", ["ls-files"], { cwd: clone })).stdout
				.trim()
				.split("\n"),
		).toEqual(["file.txt", "first.txt", "second.txt"]);

		const attempts = await (
			await AttemptRecordStore.open(
				path.join(run.data.root, "state", "attempt-records"),
			)
		).list(run.initial.runId);
		expect(attempts.map((attempt) => attempt.kind)).toEqual([
			"initial",
			"resume",
		]);
		const event = (await run.client.logs(run.initial.runId)).events.find(
			(candidate) => candidate.type === "resume-at-handoff",
		);
		expect(event?.data).toEqual({
			attemptId: resumed.attemptId,
			fromAttemptId: run.initial.attemptId,
			startCommit: firstHandoff.handoffCommit,
			messageBytes: Buffer.byteLength(resumeInput.message, "utf8"),
		});
		await expect(
			run.client.resume(run.initial.runId, resumeInput),
		).rejects.toThrow("resume budget exhausted");
		await run.data.service.shutdown();
	});

	it("keeps the first hand-off when the resumed attempt changes nothing", async () => {
		const run = await continuedService("resume-unchanged", async () => {});
		const before = await run.client.exportHandoff(run.initial.runId);
		await run.client.resume(run.initial.runId, resumeInput);
		const settled = await run.client.wait(run.initial.runId);
		expect(settled.result.status).toBe("completed");
		expect(settled.handoff?.handoffCommit).toBe(before.ref.handoffCommit);
		const after = await run.client.exportHandoff(run.initial.runId);
		expect(after.ref).toEqual(before.ref);
		expect(after.ref.attemptId).toBe(run.initial.attemptId);
		await run.data.service.shutdown();
		const restarted = await reopenService(run.data);
		const recovered = await restarted
			.forOwner({ id: "owner-resume-unchanged" })
			.exportHandoff(run.initial.runId);
		expect(recovered.ref).toEqual(before.ref);
		await restarted.shutdown();
	});

	it("refuses by name a resumed attempt that reverts to the baseline", async () => {
		const run = await continuedService("resume-revert", async (worktree) => {
			await rm(path.join(worktree.worktreePath, "first.txt"));
		});
		const before = await run.client.exportHandoff(run.initial.runId);
		await run.client.resume(run.initial.runId, resumeInput);
		const settled = await run.client.wait(run.initial.runId);
		expect(run.observed[1]?.captureError).toBe(
			"worktree reverted the hand-off it started at; its final tree equals the baseline",
		);
		expect(settled.result.status).toBe("failed");
		expect((await run.client.exportHandoff(run.initial.runId)).ref).toEqual(
			before.ref,
		);
		const summary = (await run.client.listRuns()).runs[0];
		expect(summary?.retryable).toBe(false);
		await expect(run.client.retry(run.initial.runId)).rejects.toThrow(
			"retry would discard the run's hand-off; resume at the hand-off instead",
		);
		await run.data.service.shutdown();
	});

	it("refuses a run with no hand-off, a read-only run, and spent resumes", async () => {
		const empty = await continuedService("resume-empty", async () => {}, {
			firstChanges: false,
		});
		expect(empty.first.handoff?.handoffCommit).toBeUndefined();
		await expect(
			empty.client.resume(empty.initial.runId, resumeInput),
		).rejects.toThrow("run has no exported hand-off to continue from");
		await empty.data.service.shutdown();

		const spent = await continuedService("resume-spent", async () => {}, {
			resumes: 0,
		});
		await expect(
			spent.client.resume(spent.initial.runId, resumeInput),
		).rejects.toThrow("resume budget exhausted");
		await expect(
			spent.client.resume(spent.initial.runId, {
				...resumeInput,
				message: " ",
			}),
		).rejects.toThrow(
			"resume message must be non-blank and at most 65536 bytes",
		);
		await expect(
			spent.client.resume(spent.initial.runId, {
				...resumeInput,
				message: "x".repeat(64 * 1024 + 1),
			}),
		).rejects.toThrow(
			"resume message must be non-blank and at most 65536 bytes",
		);
		await spent.data.service.shutdown();

		const readOnly = await serviceFor("resume-read-only", async (input) => {
			const execution = {
				result: result(input.plan.runId, "completed"),
				output: "read",
				sessionFile: undefined,
				handoff: undefined,
				structuredOutput: undefined,
				error: undefined,
			};
			await input.journal.writeSnapshot(execution);
			return execution;
		});
		const client = readOnly.service.forOwner({ id: "owner-read-only" });
		const preflight = await client.preflight(readOnly.request);
		const receipt = await client.launch(
			preflight.preflightId,
			preflight.identitySha256,
		);
		await client.wait(receipt.runId);
		await expect(client.resume(receipt.runId, resumeInput)).rejects.toThrow(
			"resume at hand-off requires a worktree run",
		);
		await readOnly.service.shutdown();
	});
});
