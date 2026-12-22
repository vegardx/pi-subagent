import { randomUUID } from "node:crypto";
import { access, mkdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	type EventBus,
	getAgentDir,
	type ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { type ArtifactExport, ArtifactStore } from "./artifacts/store.js";
import {
	type ArtifactRef,
	type AttemptId,
	isRunResult,
	type RunId,
	type RunResult,
	type RunStatus,
	type Usage,
	UsageSchema,
} from "./contracts.js";
import type {
	AgentLaunchPlan,
	ExactModelRequest,
	ResourceGrant,
	SubagentRequest,
} from "./launch-contracts.js";
import { DEFAULT_MAX_TASK_COST } from "./launch-contracts.js";
import {
	InvalidRunTransitionError,
	transitionRunStatus,
} from "./lifecycle/reducer.js";
import { resolveModelAdmission } from "./model-admission-provider.js";
import {
	type AttemptRecord,
	AttemptRecordStore,
} from "./persistence/attempt-record.js";
import {
	type JournalEvent,
	PersistenceCorruptionError,
	RunJournal,
} from "./persistence/journal.js";
import { OperationIndex } from "./persistence/operation-index.js";
import {
	createRetentionManager,
	type RetentionPin,
	type RetentionReport,
	type RetentionRun,
} from "./persistence/retention.js";
import {
	acquireRunLease,
	type RunLease,
	RunLeaseUnavailableError,
} from "./persistence/run-lease.js";
import { RunRecordStore } from "./persistence/run-record.js";
import {
	describeQuarantine,
	quarantineStaleState,
} from "./persistence/store-revision.js";
import { type DiscoveredAgent, discoverAgents } from "./preflight/agents.js";
import { canonicalSha256 } from "./preflight/canonical.js";
import {
	compileLaunchPlan,
	type ResolvedSandbox,
} from "./preflight/compile.js";
import {
	type ForkContextProjection,
	projectForkContext,
} from "./preflight/context.js";
import {
	assertContextFileProjection,
	type ContextFileProjection,
	discoverAndProjectContextFiles,
} from "./preflight/context-files.js";
import { createExactModelResolver } from "./preflight/models.js";
import { digestFileResource } from "./preflight/resources.js";
import {
	discoverAndProjectSkills,
	type SkillProjection,
} from "./preflight/skills.js";
import {
	preflightWorkspace,
	repeatWorkspaceRequest,
	type WorkspacePreflight,
} from "./preflight/workspace.js";
import {
	createHostProcessController,
	type ProcessController,
	type ProcessIdentity,
	processIdentitiesEqual,
} from "./reconciliation/process.js";
import {
	type AttemptControl,
	type AttemptExecutionResult,
	runNativeAttempt,
} from "./runtime/attempt.js";
import { remainingTotalTokens } from "./runtime/budget.js";
import { type HostToolDeclaration, hostToolMap } from "./runtime/host-tools.js";
import {
	type LiveRunSnapshot,
	LiveRunTracker,
	SUBAGENT_LIVE_CHANNEL,
} from "./runtime/live-stream.js";
import { createFinalAnswerController } from "./runtime/structured-output.js";
import type { VmCapacityManager } from "./sandbox/capacity.js";
import type { WarmCheckpointOptions } from "./sandbox/gondolin.js";
import { resolveSessionModel } from "./session-model-provider.js";
import {
	createAttemptWorktree,
	createReadOnlySnapshot,
	exportWorktreeHandoff,
	type HandoffExport,
	handoffRefName,
	listRunSnapshots,
	observeWorktree,
	readWorktreeRecord,
	releaseWorktreeBranch,
	removeCleanWorktree,
	removeReadOnlySnapshot,
	type SnapshotRecord,
	type WorktreeRecord,
} from "./workspace/worktree.js";

export type OwnerRegistration = {
	id: string;
	parentSessionId?: string;
	parentSessionFile?: string;
	workflowRunId?: string;
};

export type SubagentPreflight = {
	preflightId: string;
	identitySha256: string;
	expiresAt: string;
	launchPlan: AgentLaunchPlan;
};

export type RunReceipt = {
	runId: RunId;
	attemptId: AttemptId;
	status: RunStatus;
};

export type RunView = RunReceipt & {
	result?: AttemptExecutionResult;
};

export const RUN_ACTIONS = [
	"steer",
	"follow-up",
	"stop",
	"retry",
	"resume",
	"reconcile",
	"release-workspace",
	"abandon",
	"pin",
	"unpin",
	"export-output",
	"export-handoff",
] as const;
export type RunAction = (typeof RUN_ACTIONS)[number];

export const HANDOFF_EXPORT_STATUSES: readonly RunStatus[] = Object.freeze([
	"completed",
	"failed",
	"cancelled",
	"cleanup-blocked",
]);

export function isRunAction(value: string): value is RunAction {
	return (RUN_ACTIONS as readonly string[]).includes(value);
}

export type RunActionFacts = {
	status: RunStatus;
	pinned: boolean;
	controllable: boolean;
	retryable: boolean;
	retryAvailable: boolean;
	resumable: boolean;
	abandonable: boolean;
	retainedWorktree: boolean;
	workspaceReleasable: boolean;
	hasOutput: boolean;
	hasHandoff: boolean;
};

export function availableRunActions(
	facts: RunActionFacts,
): readonly RunAction[] {
	const actions: RunAction[] = [];
	if (facts.status === "active") {
		if (facts.controllable) actions.push("steer", "follow-up");
		actions.push("stop");
	}
	if (facts.retryable && facts.retryAvailable) actions.push("retry");
	if (facts.resumable) actions.push("resume");
	if (facts.status === "interrupted" && facts.abandonable) {
		actions.push("abandon");
	}
	if (facts.status === "cleanup-blocked") actions.push("reconcile");
	if (
		facts.retainedWorktree &&
		facts.workspaceReleasable &&
		!["active", "stopping", "interrupted"].includes(facts.status)
	) {
		actions.push("release-workspace");
	}
	if (
		["completed", "failed", "cancelled", "abandoned"].includes(facts.status)
	) {
		actions.push(facts.pinned ? "unpin" : "pin");
	}
	if (facts.hasOutput) actions.push("export-output");
	if (facts.hasHandoff && HANDOFF_EXPORT_STATUSES.includes(facts.status)) {
		actions.push("export-handoff");
	}
	return Object.freeze(actions);
}

export type RunSummary = {
	runId: RunId;
	attemptId: AttemptId;
	ownerId: string;
	agentName: string;
	agentDisplayName: string;
	goalPreview: string;
	status: RunStatus;
	repositoryRoot: string;
	workspaceMode: "read-only" | "worktree";
	createdAt: string;
	updatedAt: string;
	usage?: RunResult["usage"];
	pinned: boolean;
	controllable: boolean;
	retryable: boolean;
	retryAt?: string;
	resumable: boolean;
	retainedWorktree: boolean;
	requiresAttention: boolean;
	availableActions: readonly RunAction[];
};

export type RunQuery = {
	repositoryRoot?: string;
	ownerId?: string;
	statuses?: RunStatus[];
	search?: string;
	limit?: number;
	cursor?: string;
};

export type RunPage = {
	runs: RunSummary[];
	nextCursor?: string;
	total: number;
};

export type AttemptSummary = {
	attemptId: AttemptId;
	ordinal: number;
	kind: "initial" | "retry" | "resume";
	createdAt: string;
};

export type RunInspection = {
	summary: RunSummary;
	plan: AgentLaunchPlan;
	attempts: AttemptSummary[];
	result?: AttemptExecutionResult;
};

export type RunLogPage = {
	events: JournalEvent[];
	nextCursor?: string;
	total: number;
};

export type RunObservation = {
	runId: RunId;
	status: RunStatus;
};

export type ControlInput = {
	operationId: string;
	text: string;
};

/** Upper bound on a resume message, the same as a steer or follow-up text. */
export const MAX_RESUME_MESSAGE_BYTES = 64 * 1024;

/**
 * Continues a run's own session in a fresh worktree checked out at the run's
 * latest hand-off. `message` is the restored session's first user message.
 */
export type ResumeInput = {
	continueFromHandoff: true;
	message: string;
};

export type ControlReceipt = {
	operationId: string;
	state: "accepted-by-session" | "missed" | "failed";
};

export type ReconcileResult = {
	run: RunView;
	sandboxProcess: "absent" | "present" | "not-started" | "unknown";
	workspace: "not-needed" | "retained" | "absent" | "unknown";
};

export type SubagentClient = {
	preflight(request: SubagentRequest): Promise<SubagentPreflight>;
	launch(
		preflightId: string,
		expectedIdentitySha256: string,
	): Promise<RunReceipt>;
	findByOperation(operationId: string): Promise<RunReceipt | undefined>;
	status(runId: RunId): Promise<RunView>;
	listRuns(query?: Omit<RunQuery, "ownerId">): Promise<RunPage>;
	logs(
		runId: RunId,
		options?: { cursor?: string; limit?: number; tail?: number },
	): Promise<RunLogPage>;
	wait(runId: RunId): Promise<AttemptExecutionResult>;
	interrupt(runId: RunId): Promise<RunReceipt>;
	steer(runId: RunId, input: ControlInput): Promise<ControlReceipt>;
	followUp(runId: RunId, input: ControlInput): Promise<ControlReceipt>;
	retry(runId: RunId): Promise<RunReceipt>;
	resume(runId: RunId, input?: ResumeInput): Promise<RunReceipt>;
	reconcile(runId: RunId): Promise<ReconcileResult>;
	release(runId: RunId): Promise<RunReceipt>;
	abandon(runId: RunId): Promise<RunReceipt>;
	pin(runId: RunId, reason: string): Promise<RetentionPin>;
	unpin(runId: RunId): Promise<boolean>;
	exportArtifact(
		runId: RunId,
		ref: ArtifactRef,
		maxBytes?: number,
	): Promise<ArtifactExport>;
	exportHandoff(
		runId: RunId,
		options?: { maxBytes?: number },
	): Promise<HandoffExport>;
};

export type SubagentService = {
	forOwner(owner: OwnerRegistration): SubagentClient;
	listRuns(query?: RunQuery): Promise<RunPage>;
	inspectRun(runId: RunId): Promise<RunInspection>;
	runLogs(
		runId: RunId,
		options?: { cursor?: string; limit?: number; tail?: number },
	): Promise<RunLogPage>;
	subscribe(listener: (event: RunObservation) => void): () => void;
	getLiveState(runId: RunId): LiveRunSnapshot | undefined;
	subscribeLive(listener: (snapshot: LiveRunSnapshot) => void): () => void;
	prune(options?: {
		dryRun?: boolean;
		maxAgeMs?: number;
		maxBytes?: number;
	}): Promise<RetentionReport>;
	shutdown(): Promise<void>;
};

type PreparedPreflight = SubagentPreflight & {
	ownerId: string;
	requestSha256: string;
	agent: DiscoveredAgent;
	/** The request's own agent roots, re-resolved for the launch drift check. */
	agentRoots?: readonly string[];
	workspace: WorkspacePreflight;
	skills: SkillProjection;
	contextFiles: ContextFileProjection;
	forkContext?: ForkContextProjection;
};

type ActiveRun = {
	ownerId: string;
	plan: AgentLaunchPlan;
	workspace: WorkspacePreflight;
	skills: SkillProjection;
	contextFiles: ContextFileProjection;
	forkContext?: ForkContextProjection;
	journal: RunJournal;
	artifacts: ArtifactStore;
	abort: AbortController;
	promise: Promise<AttemptExecutionResult>;
	result?: AttemptExecutionResult;
	status: RunStatus;
	createdAt: string;
	control?: AttemptControl;
	controlReceipts: Map<string, ControlReceipt>;
	controlTail: Promise<void>;
	/** Run lease this seat still holds because the attempt ended cleanup-blocked. */
	lease?: RunLease;
};

type AttemptExecutor = typeof runNativeAttempt;

/** Tool names this runtime implements inside the attempt VM. */
export const IMPLEMENTED_TOOLS = new Set([
	"read",
	"write",
	"edit",
	"bash",
	"grep",
	"find",
	"ls",
]);

/**
 * A read-only attempt without `startAt` mounts the live checkout and owns no
 * host workspace; every other attempt owns a checkout it must prove removed.
 */
function sharesLiveCheckout(plan: AgentLaunchPlan): boolean {
	return (
		plan.workspace.mode === "read-only" && plan.workspace.startAt === undefined
	);
}

function deterministicIds(ownerId: string, request: SubagentRequest) {
	const identity = canonicalSha256({ ownerId, request });
	return {
		runId: `run_${identity.slice(0, 48)}`,
		attemptId: `attempt_${identity.slice(0, 48)}`,
		requestSha256: canonicalSha256(request),
	};
}

function hasPendingAbandonment(events: readonly JournalEvent[]): boolean {
	const requested = events.findLastIndex(
		(event) => event.type === "run-abandoning",
	);
	const completed = events.findLastIndex(
		(event) => event.type === "run-abandoned",
	);
	return requested >= 0 && requested > completed;
}

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: 0,
	};
}

async function pathState(
	filePath: string,
): Promise<"present" | "absent" | "unknown"> {
	try {
		await stat(filePath);
		return "present";
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
		return "unknown";
	}
}

export class RetryBackoffError extends Error {
	constructor(readonly retryAt: string) {
		super(`retry backoff remains active until ${retryAt}`);
		this.name = "RetryBackoffError";
	}
}

function retryDelayMs(failure: RunResult["failure"], ordinal: number): number {
	if (failure?.retry !== "backoff") return 0;
	return Math.min(
		300_000,
		(failure.retryAfterMs ?? 1_000) * 2 ** Math.min(ordinal, 8),
	);
}

function retryPlan(
	current: AgentLaunchPlan,
	result: AttemptExecutionResult,
	ordinal: number,
): AgentLaunchPlan {
	if (current.limits.retries < 1) throw new Error("retry budget exhausted");
	if (
		result.result.failure?.retry !== "manual" &&
		result.result.failure?.retry !== "backoff"
	) {
		throw new Error("failure classification does not permit retry");
	}
	const remainingRuntimeMs =
		current.limits.cumulativeRuntimeMs - result.result.runtimeMs;
	const remainingTokens = remainingTotalTokens(
		current.limits.totalTokens,
		result.result.usage,
	);
	const remainingCost = current.limits.cost - result.result.usage.cost;
	if (
		remainingRuntimeMs < 1_000 ||
		(remainingTokens !== undefined && remainingTokens < 1) ||
		remainingCost <= 0
	) {
		throw new Error("retry run-wide budget exhausted");
	}
	const attemptId = `attempt_${canonicalSha256({
		runId: current.runId,
		parentAttemptId: current.attemptId,
		ordinal,
		kind: "retry",
	}).slice(0, 48)}`;
	const { identitySha256: _identity, ...base } = current;
	const draft = {
		...base,
		attemptId,
		limits: {
			...current.limits,
			cumulativeRuntimeMs: remainingRuntimeMs,
			attemptTimeoutMs: Math.min(
				current.limits.attemptTimeoutMs,
				remainingRuntimeMs,
			),
			...(remainingTokens === undefined
				? {}
				: { totalTokens: remainingTokens }),
			cost: remainingCost,
			retries: current.limits.retries - 1,
		},
	};
	return { ...draft, identitySha256: canonicalSha256(draft) };
}

function endedWithSeat(failure: RunResult["failure"]): boolean {
	return failure?.code === "seat-interruption";
}

function resumePlan(
	current: AgentLaunchPlan,
	result: AttemptExecutionResult,
	ordinal: number,
	continueFromHandoff: boolean,
): AgentLaunchPlan {
	// The seat ending says nothing about the attempt, so continuing after it
	// spends none of the caller's resumes. Runtime, tokens, and cost still bind.
	const seatEnded =
		!continueFromHandoff && endedWithSeat(result.result.failure);
	if (!seatEnded && current.limits.resumes < 1) {
		throw new Error("resume budget exhausted");
	}
	// Continuing from a hand-off follows a terminal result, not an interruption,
	// so the failure disposition does not apply to it.
	if (!continueFromHandoff && result.result.failure?.retry !== "resume") {
		throw new Error("failure classification does not permit resume");
	}
	const remainingRuntimeMs =
		current.limits.cumulativeRuntimeMs - result.result.runtimeMs;
	const remainingTokens = remainingTotalTokens(
		current.limits.totalTokens,
		result.result.usage,
	);
	const remainingCost = current.limits.cost - result.result.usage.cost;
	if (
		remainingRuntimeMs < 1_000 ||
		(remainingTokens !== undefined && remainingTokens < 1) ||
		remainingCost <= 0
	) {
		throw new Error("resume run-wide budget exhausted");
	}
	const attemptId = `attempt_${canonicalSha256({
		runId: current.runId,
		parentAttemptId: current.attemptId,
		ordinal,
		kind: "resume",
	}).slice(0, 48)}`;
	const { identitySha256: _identity, ...base } = current;
	const draft = {
		...base,
		attemptId,
		limits: {
			...current.limits,
			cumulativeRuntimeMs: remainingRuntimeMs,
			attemptTimeoutMs: Math.min(
				current.limits.attemptTimeoutMs,
				remainingRuntimeMs,
			),
			...(remainingTokens === undefined
				? {}
				: { totalTokens: remainingTokens }),
			cost: remainingCost,
			resumes: current.limits.resumes - (seatEnded ? 0 : 1),
		},
	};
	return { ...draft, identitySha256: canonicalSha256(draft) };
}

function assertResumeInput(input: ResumeInput): void {
	if (input.continueFromHandoff !== true) {
		throw new Error("resume input requires continueFromHandoff: true");
	}
	if (
		typeof input.message !== "string" ||
		!input.message.trim() ||
		Buffer.byteLength(input.message, "utf8") > MAX_RESUME_MESSAGE_BYTES
	) {
		throw new Error(
			`resume message must be non-blank and at most ${MAX_RESUME_MESSAGE_BYTES} bytes`,
		);
	}
}

async function readAttemptWorktree(
	root: string,
	worktreeAttemptId: string,
): Promise<WorktreeRecord | undefined> {
	try {
		return await readWorktreeRecord(
			path.join(root, "workspace", "records", `${worktreeAttemptId}.json`),
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/**
 * The hand-off a worktree leaves its run with: its own capture, or, when it
 * continued from one of the run's earlier hand-offs and captured nothing new,
 * that earlier hand-off, which then remains the run's hand-off.
 */
async function carriedHandoff(
	root: string,
	attempts: readonly AttemptRecord[],
	record: WorktreeRecord | undefined,
): Promise<WorktreeRecord | undefined> {
	if (!record || record.handoffCommit) return record;
	if (!record.startCommit) return undefined;
	for (const attempt of attempts) {
		const id = attempt.worktreeAttemptId;
		if (!id || id === record.attemptId) continue;
		const prior = await readAttemptWorktree(root, id);
		if (
			prior?.runId === record.runId &&
			prior.handoffCommit === record.startCommit
		) {
			return prior;
		}
	}
	return undefined;
}

type SessionEvidence =
	| { state: "absent" }
	| { state: "valid"; file: string; sessionId: string }
	| { state: "unknown" };

async function observeSessionEvidence(
	root: string,
	events: JournalEvent[],
	preferredFile?: string,
): Promise<SessionEvidence> {
	const event = [...events]
		.reverse()
		.find((candidate) => candidate.type === "session-started");
	const data = event?.data as
		| { sessionId?: unknown; sessionFile?: unknown }
		| undefined;
	const sessionId = data?.sessionId;
	const candidateFile = preferredFile ?? data?.sessionFile;
	if (typeof sessionId !== "string" || typeof candidateFile !== "string") {
		return { state: "absent" };
	}
	try {
		const sessionsRoot = await realpath(path.join(root, "sessions"));
		const file = await realpath(candidateFile);
		if (!isInsidePath(sessionsRoot, file)) return { state: "unknown" };
		const manager = SessionManager.open(file);
		return manager.getSessionId() === sessionId
			? { state: "valid", file, sessionId }
			: { state: "unknown" };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { state: "absent" };
		}
		return { state: "unknown" };
	}
}

function isInsidePath(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	return (
		relative === "" ||
		(relative !== ".." &&
			!relative.startsWith(`..${path.sep}`) &&
			!path.isAbsolute(relative))
	);
}

function assertSkillProjection(
	plan: AgentLaunchPlan,
	skills: SkillProjection,
): void {
	const planned = plan.resources
		.filter((resource) => resource.kind === "skill")
		.map((resource) => `${resource.name}:${resource.source}:${resource.sha256}`)
		.sort();
	const current = skills.catalog
		.map((skill) => `${skill.name}:${skill.hostFilePath}:${skill.sha256}`)
		.sort();
	if (canonicalSha256(planned) !== canonicalSha256(current)) {
		throw new Error("skill catalog changed after preflight");
	}
}

function assertHostToolProjection(
	plan: AgentLaunchPlan,
	hostTools: ReadonlyMap<string, HostToolDeclaration>,
): void {
	for (const name of plan.tools) {
		if (IMPLEMENTED_TOOLS.has(name)) continue;
		const declaration = hostTools.get(name);
		const grant = plan.resources.find(
			(resource) => resource.kind === "tool" && resource.name === name,
		);
		if (
			!declaration ||
			grant?.source !== declaration.source ||
			grant.sha256 !== declaration.identitySha256
		) {
			throw new Error(`host tool changed after preflight: ${name}`);
		}
	}
}

/**
 * The agent definition a request names. A definition's own templates win: the
 * roots a request carries resolve first, and the service's own discovery only
 * fills a name no root defines, so an owner that ships a definition with its
 * package always runs that definition and a global or trusted-project
 * definition of the same name cannot shadow it. Supplied definitions load
 * under `package` scope, the same scope a package agent manifest contributes;
 * a root that does not exist contributes nothing.
 */
async function resolveRequestedAgent(
	agents: Map<string, DiscoveredAgent>,
	request: { agent: string; agentRoots?: readonly string[] },
): Promise<DiscoveredAgent | undefined> {
	const roots = request.agentRoots ?? [];
	for (const directory of roots) {
		if (!path.isAbsolute(directory)) {
			throw new Error(`agent root must be absolute: ${directory}`);
		}
	}
	if (roots.length > 0) {
		const supplied = await discoverAgents(
			roots.map((directory) => ({
				scope: "package" as const,
				directory,
				trusted: true,
			})),
		);
		const shipped = supplied.get(request.agent);
		if (shipped) return shipped;
	}
	return agents.get(request.agent);
}

function agentFromPlan(plan: AgentLaunchPlan): DiscoveredAgent {
	return {
		name: plan.agent,
		displayName: plan.agentDisplayName,
		prompt: plan.agentPrompt,
		scope: plan.agentScope,
		source: plan.agentSource,
		sha256: plan.agentSha256,
		defaultModel: plan.model,
		allowedModels: [
			`${plan.model.provider}/${plan.model.id}:${plan.model.thinking}`,
		],
		tools: [...plan.tools],
		preloadSkills: [...plan.preloadSkills],
		contextScopes: [...plan.contextScopes],
		workspaceModes: [plan.workspace.mode],
		limitCeiling: { ...plan.limits },
		memoryCeilingBytes: plan.sandbox.memoryBytes,
	};
}

function validateOwner(owner: OwnerRegistration): void {
	if (!owner.id.trim() || Buffer.byteLength(owner.id, "utf8") > 256) {
		throw new Error("owner ID must contain 1-256 UTF-8 bytes");
	}
}

function toolResources(
	agent: DiscoveredAgent,
	request: SubagentRequest,
	implementation: { canonicalPath: string; sha256: string },
	hostTools: ReadonlyMap<string, HostToolDeclaration>,
	skills: SkillProjection,
	contextFiles: ContextFileProjection,
) {
	const resources: ResourceGrant[] = [
		{
			kind: "agent",
			name: agent.name,
			source: agent.source,
			sha256: agent.sha256,
		},
	];
	for (const skill of skills.catalog) {
		resources.push({
			kind: "skill",
			name: skill.name,
			source: skill.hostFilePath,
			sha256: skill.sha256,
		});
	}
	for (const contextFile of contextFiles.files) {
		resources.push(contextFile.grant);
	}
	for (const tool of request.tools) {
		const hostTool = hostTools.get(tool);
		if (!IMPLEMENTED_TOOLS.has(tool) && !hostTool) {
			throw new Error(`tool implementation unavailable: ${tool}`);
		}
		resources.push(
			hostTool
				? {
						kind: "tool",
						name: tool,
						source: hostTool.source,
						sha256: hostTool.identitySha256,
					}
				: {
						kind: "tool",
						name: tool,
						source: `${implementation.canonicalPath}#${tool}`,
						sha256: canonicalSha256({
							implementationSha256: implementation.sha256,
							tool,
						}),
					},
		);
	}
	return resources;
}

export type SubagentExecutionDependencies = {
	modelRuntime: ModelRuntime;
	capacity: VmCapacityManager;
	sandbox: ResolvedSandbox;
	/** Per-project warm checkpoints; without it every attempt boots cold. */
	warmCheckpoints?: WarmCheckpointOptions;
};

export async function createSubagentService(options: {
	root: string;
	agents: Map<string, DiscoveredAgent>;
	modelRuntime?: ModelRuntime;
	capacity?: VmCapacityManager;
	sandbox?: ResolvedSandbox;
	loadExecution?: () => Promise<SubagentExecutionDependencies>;
	preflightTtlMs?: number;
	agentDir?: string;
	isProjectTrusted?: (cwd: string) => boolean;
	resolveModel?: (model: ExactModelRequest) => Promise<ExactModelRequest>;
	/**
	 * Pi's process-local event bus, where a host registers the session-model
	 * provider that a `model: "inherit"` request resolves through at preflight.
	 * Without it no request can inherit a session model.
	 */
	events?: EventBus;
	executeAttempt?: AttemptExecutor;
	processController?: ProcessController;
	hostTools?: readonly HostToolDeclaration[];
	resolveHostTools?: () => readonly HostToolDeclaration[];
	maxTaskCost?: number;
	/** One-line operator notices from store open; the seat decides how to show them. */
	onNotice?: (message: string) => void;
}): Promise<SubagentService> {
	const maxTaskCost = options.maxTaskCost ?? DEFAULT_MAX_TASK_COST;
	if (!Number.isFinite(maxTaskCost) || maxTaskCost < 0) {
		throw new Error("invalid maximum task cost policy");
	}
	await mkdir(options.root, { recursive: true, mode: 0o700 });
	// Revision gate before any store opens: state from an older revision is
	// moved aside so this build starts clean, and a newer revision refuses.
	const quarantine = await quarantineStaleState(options.root);
	if (quarantine) options.onNotice?.(describeQuarantine(quarantine));
	const builtToolImplementation = fileURLToPath(
		new URL("./sandbox/tools.js", import.meta.url),
	);
	const sourceToolImplementation = fileURLToPath(
		new URL("./sandbox/tools.ts", import.meta.url),
	);
	const toolImplementationPath = await access(builtToolImplementation)
		.then(() => builtToolImplementation)
		.catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return sourceToolImplementation;
			throw error;
		});
	const toolImplementation = await digestFileResource(toolImplementationPath);
	const operationIndex = await OperationIndex.open(
		path.join(options.root, "operations"),
	);
	const runRecords = await RunRecordStore.open(
		path.join(options.root, "run-records"),
	);
	const attemptRecords = await AttemptRecordStore.open(
		path.join(options.root, "attempt-records"),
	);
	const retention = await createRetentionManager({ root: options.root });
	const preflights = new Map<string, PreparedPreflight>();
	const runs = new Map<string, ActiveRun>();
	const observers = new Set<(event: RunObservation) => void>();
	const liveObservers = new Set<(snapshot: LiveRunSnapshot) => void>();
	const liveTrackers = new Map<RunId, LiveRunTracker>();
	const MAX_LIVE_TRACKERS = 64;
	const emitLive = (snapshot: LiveRunSnapshot) => {
		for (const listener of liveObservers) {
			try {
				listener(snapshot);
			} catch {
				// Live UI observation must never alter lifecycle authority.
			}
		}
		try {
			options.events?.emit(SUBAGENT_LIVE_CHANNEL, snapshot);
		} catch {
			// Ignore observer errors on the event bus.
		}
	};
	const getOrCreateLiveTracker = (
		runId: RunId,
		attemptId: string,
		goal?: string,
	): LiveRunTracker => {
		let tracker = liveTrackers.get(runId);
		if (!tracker) {
			tracker = new LiveRunTracker(runId, attemptId, goal);
			liveTrackers.set(runId, tracker);
			if (liveTrackers.size > MAX_LIVE_TRACKERS) {
				const oldest = liveTrackers.keys().next().value;
				if (oldest !== undefined && oldest !== runId) {
					liveTrackers.delete(oldest);
				}
			}
		} else {
			tracker.setAttempt(attemptId);
		}
		emitLive(tracker.snapshot());
		return tracker;
	};
	const emit = (runId: RunId, status: RunStatus) => {
		for (const observer of observers) {
			try {
				observer({ runId, status });
			} catch {
				// Observation must not alter lifecycle authority.
			}
		}
	};
	let launchTail = Promise.resolve();
	const runExclusive = async <T>(operation: () => Promise<T>): Promise<T> => {
		const previous = launchTail;
		let release = () => {};
		launchTail = new Promise<void>((resolve) => {
			release = resolve;
		});
		await previous;
		try {
			return await operation();
		} finally {
			release();
		}
	};
	const assertDurableStatus = async (
		journal: RunJournal,
		expected: RunStatus,
	): Promise<void> => {
		const events = await journal.readEvents();
		if (events.some((event) => event.type === "run-abandoned")) {
			if (expected !== "abandoned") {
				throw new Error(
					`durable run status changed from ${expected} to abandoned`,
				);
			}
			return;
		}
		if (hasPendingAbandonment(events)) {
			if (expected !== "cleanup-blocked") {
				throw new Error(
					`durable run status changed from ${expected} to cleanup-blocked`,
				);
			}
			return;
		}
		const snapshot = await journal.readSnapshot();
		const state = snapshot?.state as { result?: unknown } | undefined;
		if (!isRunResult(state?.result)) {
			throw new Error("durable run status is unavailable");
		}
		if (state.result.status !== expected) {
			throw new Error(
				`durable run status changed from ${expected} to ${state.result.status}`,
			);
		}
	};
	/**
	 * A cleanup-blocked attempt keeps its run lease in this seat. Fenced reads
	 * and cleanup for that run reuse the held lease instead of binding a second
	 * time, which the OS-owned listener would refuse as unavailable. Callers
	 * release a reused lease only when the run leaves cleanup-blocked.
	 */
	const holdRunLease = async (
		run: ActiveRun,
	): Promise<{ lease: RunLease; reused: boolean; done(): Promise<void> }> => {
		if (run.lease) {
			try {
				await run.lease.assertCurrent();
				return { lease: run.lease, reused: true, done: async () => {} };
			} catch {
				delete run.lease;
			}
		}
		const lease = await acquireRunLease({
			root: path.join(options.root, "leases"),
			runId: run.plan.runId,
		});
		return { lease, reused: false, done: () => lease.release() };
	};
	const settleHeldLease = async (run: ActiveRun): Promise<void> => {
		if (run.lease && run.status !== "cleanup-blocked") {
			const held = run.lease;
			delete run.lease;
			await held.release();
		}
	};
	const preflightTtlMs = options.preflightTtlMs ?? 5 * 60_000;
	const agentDir = options.agentDir ?? getAgentDir();
	const executeAttempt = options.executeAttempt ?? runNativeAttempt;
	const processController =
		options.processController ?? createHostProcessController();
	const currentHostTools = () =>
		hostToolMap(options.resolveHostTools?.() ?? options.hostTools ?? []);
	let executionPromise: Promise<SubagentExecutionDependencies> | undefined;
	const execution = () => {
		if (!executionPromise) {
			executionPromise = (
				options.loadExecution
					? options.loadExecution()
					: options.modelRuntime && options.capacity && options.sandbox
						? Promise.resolve({
								modelRuntime: options.modelRuntime,
								capacity: options.capacity,
								sandbox: options.sandbox,
							})
						: Promise.reject(
								new Error("execution dependencies are unavailable"),
							)
			).catch((error) => {
				executionPromise = undefined;
				throw error;
			});
		}
		return executionPromise;
	};
	const resolveModel =
		options.resolveModel ??
		(async (model: ExactModelRequest) =>
			createExactModelResolver((await execution()).modelRuntime)(model));
	/**
	 * The host session's model for a request that asks to inherit it, read at
	 * preflight so the plan records the model the person is working with then.
	 * Without an event bus there is no provider to ask.
	 */
	const inheritSessionModel = (): ExactModelRequest | undefined =>
		options.events ? resolveSessionModel(options.events) : undefined;
	/**
	 * The host's answer for a model a definition admits through `host`, asked
	 * at preflight. Without an event bus there is no provider to ask.
	 */
	const admitHostModel = (model: ExactModelRequest): boolean | undefined =>
		options.events ? resolveModelAdmission(options.events, model) : undefined;

	for (const record of await runRecords.list()) {
		const recoveredSkills: SkillProjection = {
			catalog: [],
			preloadPrompt: "",
		};
		const recoveredContextFiles: ContextFileProjection = { files: [] };
		const latestAttempt = await attemptRecords.latest(record.plan.runId);
		const recoveredPlan = latestAttempt?.plan ?? record.plan;
		let lease: RunLease;
		try {
			lease = await acquireRunLease({
				root: path.join(options.root, "leases"),
				runId: recoveredPlan.runId,
			});
		} catch (error) {
			if (error instanceof RunLeaseUnavailableError) continue;
			throw error;
		}
		try {
			const journal = await RunJournal.open(
				path.join(options.root, "runs"),
				recoveredPlan.runId,
				lease,
			);
			const artifacts = await ArtifactStore.open({
				root: path.join(options.root, "runs", recoveredPlan.runId, "artifacts"),
				maxArtifactBytes: recoveredPlan.limits.outputBytes,
				maxTotalBytes: recoveredPlan.limits.outputBytes,
				lease,
			});
			const recoveryEvents = await journal.readEvents();
			const usageCheckpoint = [...recoveryEvents].reverse().find((event) => {
				if (event.type !== "usage-checkpoint") return false;
				const data = event.data as { attemptId?: unknown } | undefined;
				return data?.attemptId === recoveredPlan.attemptId;
			});
			const checkpointData = usageCheckpoint?.data as
				| { usage?: unknown; runtimeMs?: unknown }
				| undefined;
			const checkpointUsage = Value.Check(UsageSchema, checkpointData?.usage)
				? (checkpointData?.usage as Usage)
				: emptyUsage();
			const checkpointRuntimeMs =
				typeof checkpointData?.runtimeMs === "number" &&
				Number.isSafeInteger(checkpointData.runtimeMs) &&
				checkpointData.runtimeMs >= 0
					? checkpointData.runtimeMs
					: 0;
			const snapshot = await journal.readSnapshot();
			const abandonedEvent = [...recoveryEvents]
				.reverse()
				.find((event) => event.type === "run-abandoned");
			const abandonedData = abandonedEvent?.data as
				| { result?: unknown }
				| undefined;
			const state = snapshot?.state as
				| {
						result?: unknown;
						output?: unknown;
						sessionFile?: unknown;
						handoff?: unknown;
						error?: unknown;
				  }
				| undefined;
			const latestAttemptStart = [...recoveryEvents].reverse().find((event) => {
				if (event.type !== "attempt-starting") return false;
				const data = event.data as { attemptId?: unknown } | undefined;
				return data?.attemptId === recoveredPlan.attemptId;
			});
			const snapshotCoversLatestAttempt =
				latestAttemptStart === undefined ||
				(snapshot?.lastSequence ?? 0) >= latestAttemptStart.sequence;
			const priorResult =
				snapshotCoversLatestAttempt && isRunResult(state?.result)
					? state.result
					: undefined;
			const abandonmentPending = hasPendingAbandonment(recoveryEvents);
			const persistedResult = isRunResult(abandonedData?.result)
				? abandonedData.result
				: priorResult;
			let result: RunResult;
			if (abandonmentPending) {
				result = {
					runId: recoveredPlan.runId,
					status: "cleanup-blocked",
					usage: priorResult?.usage ?? checkpointUsage,
					usageComplete: priorResult?.usageComplete ?? false,
					runtimeMs: priorResult?.runtimeMs ?? checkpointRuntimeMs,
					failure: {
						code: "workspace",
						origin: "service",
						retry: "reconcile",
						message:
							"Operator abandonment was interrupted before cleanup proof",
						guidance: "Reconcile cleanup to finish abandonment.",
					},
					sandboxCleanup: priorResult?.sandboxCleanup ?? "unknown",
					workspaceCleanup: sharesLiveCheckout(recoveredPlan)
						? "not-needed"
						: "unknown",
					truncated: priorResult?.truncated ?? false,
				};
				await journal.append("startup-reconciled", {
					status: "cleanup-blocked",
					reason: "operator abandonment requires reconciliation",
				});
				await journal.writeSnapshot({
					result,
					error: "operator abandonment requires reconciliation",
				});
			} else if (isRunResult(persistedResult)) {
				result = persistedResult;
			} else {
				result = {
					runId: recoveredPlan.runId,
					status: "cleanup-blocked",
					usage: checkpointUsage,
					usageComplete: false,
					runtimeMs: checkpointRuntimeMs,
					failure: {
						code: "unknown",
						origin: "service",
						retry: "reconcile",
						message: "Terminal state was not proved before seat loss",
						guidance: "Reconcile external state before continuing.",
					},
					sandboxCleanup: "unknown",
					workspaceCleanup: sharesLiveCheckout(recoveredPlan)
						? "not-needed"
						: "unknown",
					truncated: false,
				};
				await journal.append("startup-reconciled", {
					status: "cleanup-blocked",
					reason: "terminal state was not proved before seat loss",
				});
				await journal.writeSnapshot({
					result,
					error: "terminal state was not proved before seat loss",
				});
			}
			let recoveredHandoff: WorktreeRecord | undefined;
			if (latestAttempt?.worktreeAttemptId) {
				const latestWorktree = await readAttemptWorktree(
					options.root,
					latestAttempt.worktreeAttemptId,
				);
				recoveredHandoff =
					(await carriedHandoff(
						options.root,
						await attemptRecords.list(recoveredPlan.runId),
						latestWorktree,
					)) ?? latestWorktree;
			}
			const execution: AttemptExecutionResult = {
				result,
				output:
					result.status === "abandoned"
						? ""
						: typeof state?.output === "string"
							? state.output
							: "",
				sessionFile:
					result.status !== "abandoned" &&
					typeof state?.sessionFile === "string"
						? state.sessionFile
						: undefined,
				handoff: result.status === "abandoned" ? undefined : recoveredHandoff,
				structuredOutput:
					result.status === "abandoned" ? undefined : result.structuredOutput,
				error:
					result.status === "abandoned"
						? "run permanently abandoned by operator"
						: typeof state?.error === "string"
							? state.error
							: undefined,
			};
			const abort = new AbortController();
			const active: ActiveRun = {
				ownerId: record.ownerId,
				plan: recoveredPlan,
				workspace: record.workspace,
				skills: recoveredSkills,
				contextFiles: recoveredContextFiles,
				journal,
				artifacts,
				abort,
				promise: Promise.resolve(execution),
				result: execution,
				status: result.status,
				createdAt: record.createdAt,
				controlReceipts: new Map(),
				controlTail: Promise.resolve(),
			};
			runs.set(recoveredPlan.runId, active);
		} finally {
			await lease.release();
		}
	}

	const startAttempt = async (input: {
		ownerId: string;
		plan: AgentLaunchPlan;
		agent: DiscoveredAgent;
		workspace: WorkspacePreflight;
		skills: SkillProjection;
		contextFiles: ContextFileProjection;
		forkContext?: ForkContextProjection;
		kind: "initial" | "retry" | "resume";
		expectedPriorStatus?: RunStatus;
		ordinal: number;
		parentAttemptId?: AttemptId;
		rootPlan: AgentLaunchPlan;
		resumeSessionFile?: string;
		resumeMessage?: string;
		existingWorktree?: WorktreeRecord;
		/** The run's own hand-off the new worktree is checked out at. */
		continueFrom?: WorktreeRecord;
	}): Promise<RunReceipt> => {
		const lease = await acquireRunLease({
			root: path.join(options.root, "leases"),
			runId: input.plan.runId,
		});
		let snapshot: SnapshotRecord | undefined;
		let launched = false;
		try {
			const journal = await RunJournal.open(
				path.join(options.root, "runs"),
				input.plan.runId,
				lease,
			);
			if (input.expectedPriorStatus) {
				await assertDurableStatus(journal, input.expectedPriorStatus);
			}
			if (input.continueFrom) {
				await journal.append("resume-at-handoff", {
					attemptId: input.plan.attemptId,
					fromAttemptId: input.continueFrom.attemptId,
					startCommit: input.continueFrom.handoffCommit,
					messageBytes: Buffer.byteLength(input.resumeMessage ?? "", "utf8"),
				});
			}
			const attemptHostTools = currentHostTools();
			assertHostToolProjection(input.plan, attemptHostTools);
			const artifacts = await ArtifactStore.open({
				root: path.join(options.root, "runs", input.plan.runId, "artifacts"),
				maxArtifactBytes: input.rootPlan.limits.outputBytes,
				maxTotalBytes:
					input.rootPlan.limits.outputBytes *
					Math.max(
						input.ordinal,
						input.rootPlan.limits.retries + input.rootPlan.limits.resumes + 1,
					),
				lease,
			});
			const runRecord =
				input.kind === "initial"
					? await runRecords.create(
							input.ownerId,
							input.rootPlan,
							input.workspace,
						)
					: await runRecords.read(input.plan.runId);
			let worktree = input.existingWorktree;
			let workspacePath = input.workspace.cwd;
			if (input.plan.workspace.mode === "worktree" && !worktree) {
				worktree = await createAttemptWorktree({
					root: path.join(options.root, "workspace"),
					runId: input.plan.runId,
					attemptId: input.plan.attemptId,
					workspace: input.workspace,
					lease,
					...(input.continueFrom ? { continueFrom: input.continueFrom } : {}),
				});
			}
			if (
				input.plan.workspace.mode === "read-only" &&
				input.workspace.startAt !== undefined
			) {
				snapshot = await createReadOnlySnapshot({
					root: path.join(options.root, "workspace"),
					runId: input.plan.runId,
					attemptId: input.plan.attemptId,
					workspace: input.workspace,
					lease,
				});
			}
			const checkoutPath = worktree?.worktreePath ?? snapshot?.snapshotPath;
			if (checkoutPath) {
				workspacePath =
					input.workspace.relativeCwd === "."
						? checkoutPath
						: path.join(checkoutPath, input.workspace.relativeCwd);
			}
			await attemptRecords.create({
				ownerId: input.ownerId,
				plan: input.plan,
				lease,
				ordinal: input.ordinal,
				kind: input.kind,
				...(input.parentAttemptId
					? { parentAttemptId: input.parentAttemptId }
					: {}),
				...(worktree ? { worktreeAttemptId: worktree.attemptId } : {}),
			});
			const executionDependencies = await execution();
			const abort = new AbortController();
			let active: ActiveRun | undefined;
			let pendingControl: AttemptControl | undefined;
			const tracker = getOrCreateLiveTracker(
				input.plan.runId,
				input.plan.attemptId,
				input.plan.task.goal,
			);
			const rawPromise = executeAttempt({
				plan: input.plan,
				agent: input.agent,
				workspacePath,
				workspaceAliases: [input.workspace.cwd],
				...(worktree ? { worktree } : {}),
				...(snapshot ? { snapshot } : {}),
				modelRuntime: executionDependencies.modelRuntime,
				capacity: executionDependencies.capacity,
				...(executionDependencies.warmCheckpoints
					? { warmCheckpoints: executionDependencies.warmCheckpoints }
					: {}),
				lease,
				journal,
				artifactStore: artifacts,
				skills: input.skills,
				contextFiles: input.contextFiles,
				hostTools: input.plan.tools
					.map((name) => attemptHostTools.get(name))
					.filter((tool): tool is HostToolDeclaration => tool !== undefined),
				...(input.forkContext ? { forkContext: input.forkContext } : {}),
				sessionRoot: path.join(options.root, "sessions"),
				...(input.resumeSessionFile
					? { resumeSessionFile: input.resumeSessionFile }
					: {}),
				...(input.resumeMessage !== undefined
					? { resumeMessage: input.resumeMessage }
					: {}),
				registerControl(control) {
					pendingControl = control;
					if (active && control) active.control = control;
					else if (active) delete active.control;
					if (active) emit(active.plan.runId, active.status);
				},
				onLiveEvent(event) {
					const snap = tracker.applySessionEvent(event);
					if (snap) emitLive(snap);
				},
				signal: abort.signal,
			});
			launched = true;
			active = {
				ownerId: input.ownerId,
				plan: input.plan,
				workspace: input.workspace,
				skills: input.skills,
				contextFiles: input.contextFiles,
				...(input.forkContext ? { forkContext: input.forkContext } : {}),
				journal,
				artifacts,
				abort,
				promise: rawPromise,
				status: "active",
				createdAt: runRecord.createdAt,
				controlReceipts: new Map(),
				controlTail: Promise.resolve(),
				...(pendingControl ? { control: pendingControl } : {}),
				lease,
			};
			const running = active;
			const attemptWorktree = worktree;
			running.promise = rawPromise.then(
				async (executed) => {
					let result = executed;
					try {
						if (!result.handoff && attemptWorktree) {
							const carried = await carriedHandoff(
								options.root,
								await attemptRecords.list(input.plan.runId),
								attemptWorktree,
							);
							if (carried) result = { ...result, handoff: carried };
						}
						await journal.writeSnapshot(result);
					} catch (error) {
						running.status = "cleanup-blocked";
						emit(running.plan.runId, running.status);
						throw error;
					}
					running.result = result;
					running.status = result.result.status;
					if (result.result.status !== "cleanup-blocked") {
						try {
							await lease.release();
							delete running.lease;
						} catch (error) {
							running.status = "cleanup-blocked";
							emit(running.plan.runId, running.status);
							throw error;
						}
					}
					emit(running.plan.runId, running.status);
					const terminalLive = tracker.markTerminal(
						running.status === "completed" ? "done" : "failed",
						result.output
							? result.output.trim().split("\n")[0]
							: (result.error ?? running.status),
						result.result.usage.totalTokens,
					);
					emitLive(terminalLive);
					return result;
				},
				(error: unknown) => {
					running.status = "cleanup-blocked";
					emit(running.plan.runId, running.status);
					const terminalLive = tracker.markTerminal(
						"failed",
						error instanceof Error ? error.message : String(error),
					);
					emitLive(terminalLive);
					throw error;
				},
			);
			runs.set(input.plan.runId, running);
			emit(input.plan.runId, "active");
			return {
				runId: input.plan.runId,
				attemptId: input.plan.attemptId,
				status: "active",
			};
		} catch (error) {
			// Before launch nothing mounts the snapshot; once launched, the
			// attempt owns its removal.
			if (snapshot && !launched) {
				await removeReadOnlySnapshot(snapshot, lease).catch(() => {});
			}
			await lease.release();
			throw error;
		}
	};

	const removeRunSnapshots = async (
		runId: RunId,
		lease: RunLease,
	): Promise<"absent" | "unknown"> => {
		try {
			for (const record of await listRunSnapshots(
				path.join(options.root, "workspace"),
				runId,
			)) {
				await removeReadOnlySnapshot(record, lease);
			}
			return "absent";
		} catch {
			return "unknown";
		}
	};

	const retainedWorktree = async (
		run: ActiveRun,
		attempts?: Awaited<ReturnType<AttemptRecordStore["list"]>>,
	): Promise<boolean> => {
		const records = attempts ?? (await attemptRecords.list(run.plan.runId));
		for (const attempt of records) {
			const worktreeAttemptId = attempt.worktreeAttemptId;
			if (!worktreeAttemptId) continue;
			try {
				const record = await readWorktreeRecord(
					path.join(
						options.root,
						"workspace",
						"records",
						`${worktreeAttemptId}.json`,
					),
				);
				if (!record.releasedAt) return true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
				throw error;
			}
		}
		return false;
	};

	const releaseRunWorktrees = async (
		run: ActiveRun,
		lease: RunLease,
	): Promise<void> => {
		if (run.plan.workspace.mode !== "worktree") return;
		const attempts = await attemptRecords.list(run.plan.runId);
		const worktreeAttempts = [
			...new Set(
				attempts
					.map((attempt) => attempt.worktreeAttemptId)
					.filter((attemptId): attemptId is string => attemptId !== undefined),
			),
		];
		if (worktreeAttempts.length === 0) {
			throw new Error("worktree identity is unavailable");
		}
		for (const worktreeAttemptId of worktreeAttempts) {
			const record = await readWorktreeRecord(
				path.join(
					options.root,
					"workspace",
					"records",
					`${worktreeAttemptId}.json`,
				),
			);
			if ((await pathState(record.worktreePath)) === "present") {
				await removeCleanWorktree(record, lease);
			}
			await releaseWorktreeBranch(record, lease);
		}
	};

	const canReleaseRunWorktrees = async (
		run: ActiveRun,
		attempts: Awaited<ReturnType<AttemptRecordStore["list"]>>,
	): Promise<boolean> => {
		if (run.plan.workspace.mode === "read-only") return true;
		const worktreeAttemptIds = [
			...new Set(
				attempts
					.map((attempt) => attempt.worktreeAttemptId)
					.filter((attemptId): attemptId is string => attemptId !== undefined),
			),
		];
		if (worktreeAttemptIds.length === 0) return false;
		for (const attemptId of worktreeAttemptIds) {
			try {
				const record = await readWorktreeRecord(
					path.join(options.root, "workspace", "records", `${attemptId}.json`),
				);
				if (record.releasedAt) continue;
				const observation = await observeWorktree(record);
				if (observation.state === "dirty" || observation.state === "unknown") {
					return false;
				}
			} catch {
				return false;
			}
		}
		return true;
	};

	const summarizeRun = async (
		run: ActiveRun,
		pinnedRuns: Set<RunId>,
	): Promise<RunSummary> => {
		const [attempts, events] = await Promise.all([
			attemptRecords.list(run.plan.runId),
			run.journal.readEvents(),
		]);
		const latestAttempt = attempts.at(-1);
		const updatedAt = events.at(-1)?.timestamp ?? run.createdAt;
		const retryFailure = run.result?.result.failure;
		const retryTerminal = events.findLast(
			(event) => event.type === "attempt-failed",
		);
		const retryDelay = retryDelayMs(retryFailure, latestAttempt?.ordinal ?? 0);
		const retryAt =
			retryDelay > 0 && retryTerminal
				? new Date(
						Date.parse(retryTerminal.timestamp) + retryDelay,
					).toISOString()
				: undefined;
		const remainingRuntime =
			run.plan.limits.cumulativeRuntimeMs - (run.result?.result.runtimeMs ?? 0);
		const remainingTokens = run.result
			? remainingTotalTokens(
					run.plan.limits.totalTokens,
					run.result.result.usage,
				)
			: run.plan.limits.totalTokens;
		const remainingCost =
			run.plan.limits.cost - (run.result?.result.usage.cost ?? 0);
		const goalPreview = run.plan.task.goal
			.replaceAll(/\s+/g, " ")
			.slice(0, 240);
		const pinned = pinnedRuns.has(run.plan.runId);
		const controllable = run.status === "active" && run.control !== undefined;
		const retryable =
			run.status === "failed" &&
			run.result !== undefined &&
			(retryFailure?.retry === "manual" || retryFailure?.retry === "backoff") &&
			run.result.handoff?.handoffCommit === undefined &&
			run.plan.limits.retries > 0 &&
			remainingRuntime >= 1_000 &&
			(remainingTokens === undefined || remainingTokens >= 1) &&
			remainingCost > 0;
		const resumable =
			run.status === "interrupted" &&
			run.result?.sessionFile !== undefined &&
			run.result.result.failure?.retry === "resume" &&
			(run.plan.limits.resumes > 0 ||
				endedWithSeat(run.result.result.failure)) &&
			remainingRuntime >= 1_000 &&
			(remainingTokens === undefined || remainingTokens >= 1) &&
			remainingCost > 0;
		const hasRetainedWorktree = await retainedWorktree(run, attempts);
		const workspaceReleasable = await canReleaseRunWorktrees(run, attempts);
		const abandonable =
			run.status === "interrupted" &&
			(run.result?.result.sandboxCleanup === "proved" ||
				run.result?.result.sandboxCleanup === "not-needed") &&
			workspaceReleasable;
		const availableActions = availableRunActions({
			status: run.status,
			pinned,
			controllable,
			retryable,
			retryAvailable:
				retryable && (!retryAt || Date.parse(retryAt) <= Date.now()),
			resumable,
			abandonable,
			retainedWorktree: hasRetainedWorktree,
			workspaceReleasable,
			hasOutput: run.result?.result.output !== undefined,
			hasHandoff: run.result?.handoff?.handoffCommit !== undefined,
		});
		return {
			runId: run.plan.runId,
			attemptId: latestAttempt?.attemptId ?? run.plan.attemptId,
			ownerId: run.ownerId,
			agentName: run.plan.agent,
			agentDisplayName: run.plan.agentDisplayName,
			goalPreview,
			status: run.status,
			repositoryRoot: run.workspace.repositoryRoot,
			workspaceMode: run.plan.workspace.mode,
			createdAt: run.createdAt,
			updatedAt,
			...(run.result ? { usage: run.result.result.usage } : {}),
			pinned,
			controllable,
			retryable,
			...(retryAt ? { retryAt } : {}),
			resumable,
			retainedWorktree: hasRetainedWorktree,
			requiresAttention: [
				"active",
				"stopping",
				"interrupted",
				"cleanup-blocked",
			].includes(run.status),
			availableActions,
		};
	};

	const retentionRuns = async (): Promise<RetentionRun[]> => {
		const descriptors: RetentionRun[] = [];
		for (const run of runs.values()) {
			const attempts = await attemptRecords.list(run.plan.runId);
			const hasRetainedWorktree = await retainedWorktree(run, attempts);
			const events = await run.journal.readEvents();
			const terminalEvent = events.findLast((event) =>
				[
					"attempt-completed",
					"attempt-failed",
					"run-reconciled",
					"startup-reconciled",
					"run-abandoned",
				].includes(event.type),
			);
			descriptors.push({
				runId: run.plan.runId,
				status: run.status,
				...(terminalEvent ? { terminalAt: terminalEvent.timestamp } : {}),
				attemptIds: attempts.map((attempt) => attempt.attemptId),
				worktreeAttemptIds: [
					...new Set(
						attempts
							.map((attempt) => attempt.worktreeAttemptId)
							.filter(
								(attemptId): attemptId is string => attemptId !== undefined,
							),
					),
				],
				retainedWorktree: hasRetainedWorktree,
			});
		}
		return descriptors;
	};

	const readLogs = async (
		run: ActiveRun,
		logOptions: { cursor?: string; limit?: number; tail?: number } = {},
	): Promise<RunLogPage> => {
		if (logOptions.cursor !== undefined && logOptions.tail !== undefined) {
			throw new Error("log cursor and tail are mutually exclusive");
		}
		const limit = logOptions.limit ?? logOptions.tail ?? 100;
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
			throw new Error("log limit must be an integer from 1 to 500");
		}
		const events = await run.journal.readEvents();
		let offset = 0;
		if (logOptions.tail !== undefined) {
			if (
				!Number.isSafeInteger(logOptions.tail) ||
				logOptions.tail < 1 ||
				logOptions.tail > 500
			) {
				throw new Error("log tail must be an integer from 1 to 500");
			}
			offset = Math.max(0, events.length - logOptions.tail);
		} else if (logOptions.cursor !== undefined) {
			offset = Number(logOptions.cursor);
			if (
				!Number.isSafeInteger(offset) ||
				offset < 0 ||
				String(offset) !== logOptions.cursor
			) {
				throw new Error("invalid log cursor");
			}
		}
		const page = events.slice(offset, offset + limit);
		const nextOffset = offset + page.length;
		return {
			events: page,
			...(nextOffset < events.length ? { nextCursor: String(nextOffset) } : {}),
			total: events.length,
		};
	};

	const listRuns = async (query: RunQuery = {}): Promise<RunPage> => {
		const limit = query.limit ?? 50;
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
			throw new Error("run list limit must be an integer from 1 to 100");
		}
		const offset = query.cursor === undefined ? 0 : Number(query.cursor);
		if (
			!Number.isSafeInteger(offset) ||
			offset < 0 ||
			(query.cursor !== undefined && String(offset) !== query.cursor)
		) {
			throw new Error("invalid run list cursor");
		}
		const validStatuses = new Set<RunStatus>([
			"queued",
			"active",
			"stopping",
			"completed",
			"failed",
			"cancelled",
			"abandoned",
			"interrupted",
			"cleanup-blocked",
		]);
		if (query.statuses?.some((status) => !validStatuses.has(status))) {
			throw new Error("invalid run status filter");
		}
		const pins = new Set((await retention.listPins()).map((pin) => pin.runId));
		let summaries = await Promise.all(
			[...runs.values()]
				.filter(
					(run) =>
						(query.repositoryRoot === undefined ||
							run.workspace.repositoryRoot === query.repositoryRoot) &&
						(query.ownerId === undefined || run.ownerId === query.ownerId) &&
						(query.statuses === undefined ||
							query.statuses.includes(run.status)),
				)
				.map((run) => summarizeRun(run, pins)),
		);
		const search = query.search?.trim().toLowerCase();
		if (search) {
			if (Buffer.byteLength(search) > 512) {
				throw new Error("run search exceeds byte limit");
			}
			summaries = summaries.filter((run) =>
				[
					run.runId,
					run.agentDisplayName,
					run.goalPreview,
					run.repositoryRoot,
					run.status,
				]
					.join("\n")
					.toLowerCase()
					.includes(search),
			);
		}
		const priority: Record<RunStatus, number> = {
			active: 0,
			stopping: 1,
			"cleanup-blocked": 2,
			interrupted: 3,
			failed: 4,
			cancelled: 5,
			abandoned: 6,
			completed: 7,
			queued: 8,
		};
		summaries.sort(
			(left, right) =>
				priority[left.status] - priority[right.status] ||
				Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
				left.runId.localeCompare(right.runId),
		);
		const page = summaries.slice(offset, offset + limit);
		const nextOffset = offset + page.length;
		return {
			runs: page,
			...(nextOffset < summaries.length
				? { nextCursor: String(nextOffset) }
				: {}),
			total: summaries.length,
		};
	};

	return {
		subscribe(listener) {
			observers.add(listener);
			return () => observers.delete(listener);
		},

		getLiveState(runId) {
			return liveTrackers.get(runId)?.snapshot();
		},

		subscribeLive(listener) {
			liveObservers.add(listener);
			return () => liveObservers.delete(listener);
		},

		listRuns,

		async inspectRun(runId) {
			const run = runs.get(runId);
			if (!run) throw new Error("run not found");
			const pins = new Set(
				(await retention.listPins(runId)).map((pin) => pin.runId),
			);
			const attempts = await attemptRecords.list(runId);
			return {
				summary: await summarizeRun(run, pins),
				plan: run.plan,
				attempts: attempts.map((attempt) => ({
					attemptId: attempt.attemptId,
					ordinal: attempt.ordinal,
					kind: attempt.kind,
					createdAt: attempt.createdAt,
				})),
				...(run.result ? { result: run.result } : {}),
			};
		},

		runLogs(runId, logOptions) {
			const run = runs.get(runId);
			if (!run) throw new Error("run not found");
			return readLogs(run, logOptions);
		},

		async prune(pruneOptions = {}) {
			return runExclusive(async () => {
				const report = await retention.prune({
					runs: await retentionRuns(),
					dryRun: pruneOptions.dryRun ?? true,
					...(pruneOptions.maxAgeMs === undefined
						? {}
						: { maxAgeMs: pruneOptions.maxAgeMs }),
					...(pruneOptions.maxBytes === undefined
						? {}
						: { maxBytes: pruneOptions.maxBytes }),
				});
				if (!report.dryRun) {
					const removedRunIds = new Set([
						...report.pruned.map((item) => item.runId),
						...report.recoveredTrashIntents,
					]);
					for (const runId of removedRunIds) runs.delete(runId);
					for (const [preflightId, prepared] of preflights) {
						if (removedRunIds.has(prepared.launchPlan.runId)) {
							preflights.delete(preflightId);
						}
					}
				}
				return report;
			});
		},

		async shutdown() {
			const pending: Promise<unknown>[] = [];
			for (const run of runs.values()) {
				if (run.status !== "active" && run.status !== "stopping") continue;
				run.status = "stopping";
				emit(run.plan.runId, run.status);
				run.abort.abort("seat-shutdown");
				pending.push(run.promise);
			}
			await Promise.allSettled(pending);
		},

		forOwner(owner) {
			validateOwner(owner);

			const ownedRun = (runId: RunId): ActiveRun => {
				const run = runs.get(runId);
				if (!run || run.ownerId !== owner.id) throw new Error("run not found");
				return run;
			};

			const deliverControl = async (
				runId: RunId,
				kind: "steer" | "follow-up",
				input: ControlInput,
			): Promise<ControlReceipt> => {
				if (
					!input.operationId.trim() ||
					Buffer.byteLength(input.operationId, "utf8") > 256 ||
					!input.text.trim() ||
					Buffer.byteLength(input.text, "utf8") > 64 * 1024
				) {
					throw new Error("invalid control input");
				}
				const run = ownedRun(runId);
				const requestSha256 = canonicalSha256({ kind, text: input.text });
				await operationIndex.claim({
					ownerId: owner.id,
					operationId: input.operationId,
					requestSha256,
					runId,
				});
				const operation = run.controlTail.then(async () => {
					const existing = run.controlReceipts.get(input.operationId);
					if (existing) return existing;
					let receipt: ControlReceipt;
					if (run.status !== "active" || !run.control) {
						receipt = { operationId: input.operationId, state: "missed" };
					} else {
						try {
							if (kind === "steer") await run.control.steer(input.text);
							else await run.control.followUp(input.text);
							receipt = {
								operationId: input.operationId,
								state: "accepted-by-session",
							};
							await run.journal.append("control-accepted", {
								kind,
								...receipt,
							});
						} catch {
							receipt = { operationId: input.operationId, state: "failed" };
							await run.journal.append("control-failed", {
								kind,
								...receipt,
							});
						}
					}
					run.controlReceipts.set(input.operationId, receipt);
					return receipt;
				});
				run.controlTail = operation.then(
					() => undefined,
					() => undefined,
				);
				return operation;
			};

			return {
				async preflight(request) {
					if (request.limits.cost > maxTaskCost) {
						throw new Error(
							`task cost limit exceeds service policy maximum of $${maxTaskCost}`,
						);
					}
					for (const [id, prepared] of preflights) {
						if (Date.parse(prepared.expiresAt) <= Date.now())
							preflights.delete(id);
					}
					if (preflights.size >= 256) {
						throw new Error("preflight capacity exhausted");
					}
					if (request.outputSchema !== undefined) {
						createFinalAnswerController(request.outputSchema);
					}
					const agent = await resolveRequestedAgent(options.agents, request);
					if (!agent) throw new Error(`agent not found: ${request.agent}`);
					const workspace = await preflightWorkspace(request.workspace);
					const projectTrusted =
						options.isProjectTrusted?.(workspace.cwd) ?? false;
					const skills = await discoverAndProjectSkills({
						cwd: workspace.cwd,
						agentDir,
						projectTrusted,
						preloadSkills: [
							...new Set([...agent.preloadSkills, ...request.preloadSkills]),
						],
					});
					const contextFiles = await discoverAndProjectContextFiles({
						cwd: workspace.cwd,
						workspaceRoot: workspace.repositoryRoot,
						agentDir,
						projectTrusted,
						scopes: [
							...new Set([...agent.contextScopes, ...request.contextScopes]),
						],
					});
					let forkContext: ForkContextProjection | undefined;
					if (request.contextMode === "fork") {
						if (!owner.parentSessionId || !owner.parentSessionFile) {
							throw new Error(
								"fork context requires an authorized parent session",
							);
						}
						forkContext = await projectForkContext({
							parentSessionId: owner.parentSessionId,
							parentSessionFile: owner.parentSessionFile,
						});
					}
					const ids = deterministicIds(owner.id, request);
					const preflightHostTools = currentHostTools();
					const executionDependencies = await execution();
					const launchPlan = await compileLaunchPlan({
						ownerId: owner.id,
						runId: ids.runId,
						attemptId: ids.attemptId,
						request,
						agent,
						resources: toolResources(
							agent,
							request,
							toolImplementation,
							preflightHostTools,
							skills,
							contextFiles,
						),
						contextResources: contextFiles.files.map((file) => file.grant),
						workspace,
						sandbox: executionDependencies.sandbox,
						...(forkContext ? { forkContext: forkContext.grant } : {}),
						resolveModel,
						inheritSessionModel,
						admitHostModel,
					});
					const preflightId = randomUUID();
					const prepared: PreparedPreflight = {
						preflightId,
						identitySha256: launchPlan.identitySha256,
						expiresAt: new Date(Date.now() + preflightTtlMs).toISOString(),
						launchPlan,
						ownerId: owner.id,
						requestSha256: ids.requestSha256,
						agent,
						...(request.agentRoots
							? { agentRoots: [...request.agentRoots] }
							: {}),
						workspace,
						skills,
						contextFiles,
						...(forkContext ? { forkContext } : {}),
					};
					preflights.set(preflightId, prepared);
					return {
						preflightId,
						identitySha256: prepared.identitySha256,
						expiresAt: prepared.expiresAt,
						launchPlan,
					};
				},

				async launch(preflightId, expectedIdentitySha256) {
					const prepared = preflights.get(preflightId);
					if (!prepared || prepared.ownerId !== owner.id) {
						throw new Error("preflight not found");
					}
					if (Date.parse(prepared.expiresAt) <= Date.now()) {
						preflights.delete(preflightId);
						throw new Error("preflight expired");
					}
					if (prepared.identitySha256 !== expectedIdentitySha256) {
						throw new Error("preflight identity mismatch");
					}
					const currentAgent = await resolveRequestedAgent(options.agents, {
						agent: prepared.agent.name,
						...(prepared.agentRoots ? { agentRoots: prepared.agentRoots } : {}),
					});
					if (
						!currentAgent ||
						currentAgent.source !== prepared.agent.source ||
						currentAgent.sha256 !== prepared.agent.sha256
					) {
						throw new Error("agent changed after preflight");
					}
					if (path.isAbsolute(currentAgent.source)) {
						const digest = await digestFileResource(currentAgent.source);
						if (digest.sha256 !== currentAgent.sha256) {
							throw new Error("agent changed after preflight");
						}
					}
					await resolveModel(prepared.launchPlan.model);
					const currentWorkspace = await preflightWorkspace(
						repeatWorkspaceRequest(prepared.workspace),
					);
					if (
						currentWorkspace.hostPathSha256 !==
							prepared.workspace.hostPathSha256 ||
						currentWorkspace.baselineSha256 !==
							prepared.workspace.baselineSha256
					) {
						throw new Error("workspace changed after preflight");
					}
					const currentSkills = await discoverAndProjectSkills({
						cwd: currentWorkspace.cwd,
						agentDir,
						projectTrusted:
							options.isProjectTrusted?.(currentWorkspace.cwd) ?? false,
						preloadSkills: prepared.launchPlan.preloadSkills,
					});
					assertSkillProjection(prepared.launchPlan, currentSkills);
					prepared.skills = currentSkills;
					const currentContextFiles = await discoverAndProjectContextFiles({
						cwd: currentWorkspace.cwd,
						workspaceRoot: currentWorkspace.repositoryRoot,
						agentDir,
						projectTrusted:
							options.isProjectTrusted?.(currentWorkspace.cwd) ?? false,
						scopes: prepared.launchPlan.contextScopes,
					});
					assertContextFileProjection(prepared.launchPlan, currentContextFiles);
					prepared.contextFiles = currentContextFiles;
					if (prepared.launchPlan.contextMode === "fork") {
						if (!owner.parentSessionId || !owner.parentSessionFile) {
							throw new Error("fork context authorization was lost");
						}
						const currentFork = await projectForkContext({
							parentSessionId: owner.parentSessionId,
							parentSessionFile: owner.parentSessionFile,
						});
						if (
							canonicalSha256(currentFork.grant) !==
							canonicalSha256(prepared.launchPlan.forkContext)
						) {
							throw new Error("fork context changed after preflight");
						}
						prepared.forkContext = currentFork;
					}
					return runExclusive(async () => {
						const existing = runs.get(prepared.launchPlan.runId);
						if (existing) {
							if (existing.ownerId !== owner.id)
								throw new Error("run ownership mismatch");
							return {
								runId: existing.plan.runId,
								attemptId: existing.plan.attemptId,
								status: existing.status,
							};
						}
						await operationIndex.claim({
							ownerId: owner.id,
							operationId: prepared.launchPlan.operationId,
							requestSha256: prepared.requestSha256,
							runId: prepared.launchPlan.runId,
						});
						return startAttempt({
							ownerId: owner.id,
							plan: prepared.launchPlan,
							agent: prepared.agent,
							workspace: prepared.workspace,
							skills: prepared.skills,
							contextFiles: prepared.contextFiles,
							...(prepared.forkContext
								? { forkContext: prepared.forkContext }
								: {}),
							kind: "initial",
							ordinal: 0,
							rootPlan: prepared.launchPlan,
						});
					});
				},

				async findByOperation(operationId) {
					const record = await operationIndex.find(owner.id, operationId);
					if (!record) return undefined;
					const run = runs.get(record.runId);
					if (run) {
						return {
							runId: record.runId,
							attemptId: run.plan.attemptId,
							status: run.status,
						};
					}
					let persisted: Awaited<ReturnType<RunRecordStore["read"]>>;
					try {
						persisted = await runRecords.read(record.runId);
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code === "ENOENT") {
							throw new PersistenceCorruptionError(
								"operation claim has no durable run record",
							);
						}
						throw error;
					}
					if (
						persisted.ownerId !== owner.id ||
						persisted.plan.operationId !== operationId ||
						persisted.plan.runId !== record.runId
					) {
						throw new PersistenceCorruptionError(
							"operation claim and run record do not match",
						);
					}
					return {
						runId: record.runId,
						attemptId: persisted.plan.attemptId,
						status: "active",
					};
				},

				listRuns(query = {}) {
					return listRuns({ ...query, ownerId: owner.id });
				},

				async status(runId) {
					const run = ownedRun(runId);
					return {
						runId,
						attemptId: run.plan.attemptId,
						status: run.status,
						...(run.result ? { result: run.result } : {}),
					};
				},

				logs(runId, logOptions) {
					return readLogs(ownedRun(runId), logOptions);
				},

				async wait(runId) {
					return ownedRun(runId).promise;
				},

				async steer(runId, input) {
					return deliverControl(runId, "steer", input);
				},

				async followUp(runId, input) {
					return deliverControl(runId, "follow-up", input);
				},

				async retry(runId) {
					return runExclusive(async () => {
						const run = ownedRun(runId);
						if (run.status !== "failed" || !run.result) {
							throw new Error("run is not retryable");
						}
						if (
							run.result.result.failure?.retry !== "manual" &&
							run.result.result.failure?.retry !== "backoff"
						) {
							throw new Error("failure classification does not permit retry");
						}
						// A retry starts over at the plan's start, so it would drop the
						// hand-off a resumed attempt carried forward.
						if (run.result.handoff?.handoffCommit !== undefined) {
							throw new Error(
								"retry would discard the run's hand-off; resume at the hand-off instead",
							);
						}
						const latest = await attemptRecords.latest(runId);
						if (!latest || latest.attemptId !== run.plan.attemptId) {
							throw new Error("attempt history mismatch");
						}
						const retryDelay = retryDelayMs(
							run.result.result.failure,
							latest.ordinal,
						);
						if (retryDelay > 0) {
							const terminalEvent = (await run.journal.readEvents()).findLast(
								(event) => event.type === "attempt-failed",
							);
							if (!terminalEvent) {
								throw new Error("retry terminal evidence is unavailable");
							}
							const retryAt = new Date(
								Date.parse(terminalEvent.timestamp) + retryDelay,
							);
							if (retryAt.getTime() > Date.now()) {
								throw new RetryBackoffError(retryAt.toISOString());
							}
						}
						const rootRecord = await runRecords.read(runId);
						const workspace = await preflightWorkspace(
							repeatWorkspaceRequest(run.workspace),
						);
						if (
							workspace.hostPathSha256 !== run.workspace.hostPathSha256 ||
							workspace.baselineSha256 !== run.workspace.baselineSha256
						) {
							throw new Error("workspace changed before retry");
						}
						const agent =
							options.agents.get(run.plan.agent) ?? agentFromPlan(run.plan);
						if (path.isAbsolute(agent.source)) {
							const digest = await digestFileResource(agent.source);
							if (digest.sha256 !== agent.sha256) {
								throw new Error("agent changed before retry");
							}
						}
						await resolveModel(run.plan.model);
						const skills = await discoverAndProjectSkills({
							cwd: workspace.cwd,
							agentDir,
							projectTrusted:
								options.isProjectTrusted?.(workspace.cwd) ?? false,
							preloadSkills: run.plan.preloadSkills,
						});
						assertSkillProjection(run.plan, skills);
						const contextFiles = await discoverAndProjectContextFiles({
							cwd: workspace.cwd,
							workspaceRoot: workspace.repositoryRoot,
							agentDir,
							projectTrusted:
								options.isProjectTrusted?.(workspace.cwd) ?? false,
							scopes: run.plan.contextScopes,
						});
						assertContextFileProjection(run.plan, contextFiles);
						let forkContext: ForkContextProjection | undefined;
						if (run.plan.contextMode === "fork") {
							if (!owner.parentSessionId || !owner.parentSessionFile) {
								throw new Error(
									"fork retry requires the authorized parent session",
								);
							}
							forkContext = await projectForkContext({
								parentSessionId: owner.parentSessionId,
								parentSessionFile: owner.parentSessionFile,
							});
							if (
								canonicalSha256(forkContext.grant) !==
								canonicalSha256(run.plan.forkContext)
							) {
								throw new Error("fork context changed before retry");
							}
						}
						const plan = retryPlan(run.plan, run.result, latest.ordinal + 1);
						return startAttempt({
							ownerId: owner.id,
							plan,
							agent,
							workspace,
							skills,
							contextFiles,
							...(forkContext ? { forkContext } : {}),
							kind: "retry",
							expectedPriorStatus: "failed",
							ordinal: latest.ordinal + 1,
							parentAttemptId: latest.attemptId,
							rootPlan: rootRecord.plan,
						});
					});
				},

				async resume(runId, input) {
					if (input !== undefined) assertResumeInput(input);
					return runExclusive(async () => {
						const run = ownedRun(runId);
						const continuing = input !== undefined;
						if (continuing) {
							if (run.plan.workspace.mode !== "worktree") {
								throw new Error("resume at hand-off requires a worktree run");
							}
							try {
								transitionRunStatus(run.status, { type: "resume-at-handoff" });
							} catch (error) {
								if (!(error instanceof InvalidRunTransitionError)) throw error;
								throw new Error(
									`resume at hand-off requires a completed, failed, or cancelled run; run is ${run.status}`,
								);
							}
							if (!run.result?.handoff?.handoffCommit) {
								throw new Error(
									"run has no exported hand-off to continue from",
								);
							}
						} else {
							if (run.status !== "interrupted" || !run.result?.sessionFile) {
								throw new Error("run is not resumable");
							}
							if (run.result.result.failure?.retry !== "resume") {
								throw new Error(
									"failure classification does not permit resume",
								);
							}
						}
						const prior = run.result;
						if (!prior?.sessionFile) {
							throw new Error("run has no retained session to resume");
						}
						const latest = await attemptRecords.latest(runId);
						if (!latest || latest.attemptId !== run.plan.attemptId) {
							throw new Error("attempt history mismatch");
						}
						const plan = resumePlan(
							run.plan,
							prior,
							latest.ordinal + 1,
							continuing,
						);
						const rootRecord = await runRecords.read(runId);
						const sessionEvidence = await observeSessionEvidence(
							options.root,
							await run.journal.readEvents(),
							prior.sessionFile,
						);
						if (sessionEvidence.state !== "valid") {
							throw new Error("retained session identity is unproved");
						}
						const sessionFile = sessionEvidence.file;
						const workspace = await preflightWorkspace(
							repeatWorkspaceRequest(run.workspace),
						);
						if (
							workspace.hostPathSha256 !== run.workspace.hostPathSha256 ||
							workspace.baselineSha256 !== run.workspace.baselineSha256
						) {
							throw new Error("workspace changed before resume");
						}
						const agent =
							options.agents.get(run.plan.agent) ?? agentFromPlan(run.plan);
						if (path.isAbsolute(agent.source)) {
							const digest = await digestFileResource(agent.source);
							if (digest.sha256 !== agent.sha256) {
								throw new Error("agent changed before resume");
							}
						}
						await resolveModel(run.plan.model);
						const skills = await discoverAndProjectSkills({
							cwd: workspace.cwd,
							agentDir,
							projectTrusted:
								options.isProjectTrusted?.(workspace.cwd) ?? false,
							preloadSkills: run.plan.preloadSkills,
						});
						assertSkillProjection(run.plan, skills);
						const contextFiles = await discoverAndProjectContextFiles({
							cwd: workspace.cwd,
							workspaceRoot: workspace.repositoryRoot,
							agentDir,
							projectTrusted:
								options.isProjectTrusted?.(workspace.cwd) ?? false,
							scopes: run.plan.contextScopes,
						});
						assertContextFileProjection(run.plan, contextFiles);
						let existingWorktree: WorktreeRecord | undefined;
						let continueFrom: WorktreeRecord | undefined;
						if (continuing) {
							const handoff = prior.handoff;
							continueFrom = handoff
								? await readAttemptWorktree(options.root, handoff.attemptId)
								: undefined;
							if (
								!handoff ||
								!continueFrom ||
								continueFrom.runId !== runId ||
								continueFrom.attemptId !== handoff.attemptId ||
								continueFrom.handoffCommit !== handoff.handoffCommit ||
								continueFrom.baselineHead !== handoff.baselineHead ||
								continueFrom.handoffRef !==
									handoffRefName(runId, handoff.attemptId)
							) {
								throw new Error("durable handoff identity mismatch");
							}
						} else if (run.plan.workspace.mode === "worktree") {
							existingWorktree = await readWorktreeRecord(
								path.join(
									options.root,
									"workspace",
									"records",
									`${latest.worktreeAttemptId ?? latest.attemptId}.json`,
								),
							);
							if (
								existingWorktree.runId !== runId ||
								existingWorktree.attemptId !== latest.worktreeAttemptId ||
								existingWorktree.releasedAt
							) {
								throw new Error(
									"retained worktree identity is invalid for resume",
								);
							}
							const observation = await observeWorktree(existingWorktree);
							if (
								observation.state !== "clean" &&
								observation.state !== "dirty"
							) {
								throw new Error(
									`retained worktree is unavailable for resume: ${observation.state}`,
								);
							}
						}
						return startAttempt({
							ownerId: owner.id,
							plan,
							agent,
							workspace,
							skills,
							contextFiles,
							kind: "resume",
							expectedPriorStatus: run.status,
							ordinal: latest.ordinal + 1,
							parentAttemptId: latest.attemptId,
							rootPlan: rootRecord.plan,
							resumeSessionFile: sessionFile,
							...(input ? { resumeMessage: input.message } : {}),
							...(existingWorktree ? { existingWorktree } : {}),
							...(continueFrom ? { continueFrom } : {}),
						});
					});
				},

				async reconcile(runId) {
					const run = ownedRun(runId);
					if (run.status !== "cleanup-blocked") {
						return {
							run: {
								runId,
								attemptId: run.plan.attemptId,
								status: run.status,
								...(run.result ? { result: run.result } : {}),
							},
							sandboxProcess: "absent",
							workspace: sharesLiveCheckout(run.plan) ? "not-needed" : "absent",
						};
					}
					const held = await holdRunLease(run);
					const lease = held.lease;
					try {
						const journal = await RunJournal.open(
							path.join(options.root, "runs"),
							runId,
							lease,
						);
						await assertDurableStatus(journal, "cleanup-blocked");
						const events = await journal.readEvents();
						const abandonmentPending = hasPendingAbandonment(events);
						const sandboxEvent = [...events]
							.reverse()
							.find((event) => event.type === "sandbox-started");
						const sandboxData = sandboxEvent?.data as
							| {
									hostPid?: unknown;
									hostProcessIdentity?: unknown;
							  }
							| undefined;
						const recordedIdentity = sandboxData?.hostProcessIdentity as
							| Partial<ProcessIdentity>
							| undefined;
						let sandboxProcess: ReconcileResult["sandboxProcess"];
						if (sandboxEvent === undefined) {
							sandboxProcess = "not-started";
						} else if (
							typeof sandboxData?.hostPid !== "number" ||
							recordedIdentity?.pid !== sandboxData.hostPid ||
							typeof recordedIdentity.startedAtMs !== "number" ||
							typeof recordedIdentity.commandSha256 !== "string" ||
							!/^[a-f0-9]{64}$/.test(recordedIdentity.commandSha256)
						) {
							sandboxProcess = "unknown";
						} else {
							const identity = recordedIdentity as ProcessIdentity;
							const observation = await processController.observe(identity.pid);
							if (observation.state === "absent") {
								sandboxProcess = "absent";
							} else if (
								observation.state === "present" &&
								processIdentitiesEqual(observation.identity, identity)
							) {
								sandboxProcess = await processController.terminate(identity);
							} else {
								sandboxProcess = "unknown";
							}
						}
						let workspace: ReconcileResult["workspace"];
						if (sharesLiveCheckout(run.plan)) {
							workspace = "not-needed";
						} else if (run.plan.workspace.mode === "read-only") {
							// A snapshot is removable only once no VM can mount it.
							workspace =
								sandboxProcess === "absent" || sandboxProcess === "not-started"
									? await removeRunSnapshots(runId, lease)
									: "unknown";
						} else {
							const attempts = await attemptRecords.list(runId);
							const worktreeAttemptIds = [
								...new Set(
									attempts
										.map((attempt) => attempt.worktreeAttemptId)
										.filter(
											(attemptId): attemptId is string =>
												attemptId !== undefined,
										),
								),
							];
							if (worktreeAttemptIds.length === 0) {
								workspace = "unknown";
							} else {
								const states: Array<"absent" | "retained" | "unknown"> = [];
								for (const attemptId of worktreeAttemptIds) {
									try {
										const record = await readWorktreeRecord(
											path.join(
												options.root,
												"workspace",
												"records",
												`${attemptId}.json`,
											),
										);
										if (
											record.runId !== runId ||
											record.attemptId !== attemptId
										) {
											states.push("unknown");
											continue;
										}
										const observation = await observeWorktree(record);
										states.push(
											observation.state === "absent"
												? "absent"
												: observation.state === "unknown"
													? "unknown"
													: "retained",
										);
									} catch {
										states.push("unknown");
									}
								}
								workspace = states.includes("unknown")
									? "unknown"
									: states.includes("retained")
										? "retained"
										: "absent";
							}
						}
						const observedSandboxCleanup =
							sandboxProcess === "not-started"
								? "not-needed"
								: sandboxProcess === "absent"
									? "proved"
									: "unknown";
						const sandboxCleanup =
							abandonmentPending &&
							(run.result?.result.sandboxCleanup === "proved" ||
								run.result?.result.sandboxCleanup === "not-needed")
								? run.result.result.sandboxCleanup
								: observedSandboxCleanup;
						const workspaceCleanup =
							workspace === "not-needed"
								? "not-needed"
								: workspace === "retained"
									? "retained"
									: workspace === "absent"
										? "proved"
										: "unknown";
						const sessionEvidence = await observeSessionEvidence(
							options.root,
							events,
							run.result?.sessionFile,
						);
						const sessionFile =
							sessionEvidence.state === "valid"
								? sessionEvidence.file
								: undefined;
						const cleanupProved =
							(sandboxCleanup === "proved" ||
								sandboxCleanup === "not-needed") &&
							(workspaceCleanup === "proved" ||
								workspaceCleanup === "not-needed");
						const canClassify =
							(sandboxCleanup === "proved" ||
								sandboxCleanup === "not-needed") &&
							workspaceCleanup !== "unknown" &&
							sessionEvidence.state !== "unknown";
						const status: RunResult["status"] = abandonmentPending
							? cleanupProved
								? "abandoned"
								: "cleanup-blocked"
							: canClassify
								? sessionEvidence.state === "valid"
									? "interrupted"
									: "failed"
								: "cleanup-blocked";
						if (status === "abandoned") {
							const transitioned = transitionRunStatus("cleanup-blocked", {
								type: "cleanup-proved",
								terminalStatus: "abandoned",
								sandboxCleanup,
								workspaceCleanup,
							});
							if (transitioned !== "abandoned") {
								throw new Error("cleanup proof did not permit abandonment");
							}
						}
						const result: RunResult = {
							runId,
							status,
							...(!abandonmentPending && run.result?.result.output
								? { output: run.result.result.output }
								: {}),
							...(!abandonmentPending &&
							run.result?.result.structuredOutput !== undefined
								? { structuredOutput: run.result.result.structuredOutput }
								: {}),
							usage: run.result?.result.usage ?? emptyUsage(),
							usageComplete: run.result?.result.usageComplete ?? false,
							runtimeMs: run.result?.result.runtimeMs ?? 0,
							failure:
								status === "abandoned"
									? {
											code: "operator-abandoned",
											origin: "operator",
											retry: "never",
											message:
												"Operator permanently abandoned the interrupted run",
											guidance: "Inspect retained journal evidence if needed.",
										}
									: status === "interrupted"
										? {
												code: "seat-interruption",
												origin: "service",
												retry: "resume",
												message: "Prior attempt ended before terminal proof",
												guidance:
													"Resume the retained session in a fresh VM after validation.",
											}
										: status === "cleanup-blocked"
											? {
													code: "sandbox-cleanup",
													origin: "service",
													retry: "reconcile",
													message: "External cleanup remains unproved",
													guidance:
														"Reconcile recorded sandbox and workspace identities.",
												}
											: {
													code: "unknown",
													origin: "service",
													retry: "reconcile",
													message:
														"Prior attempt failed without terminal proof",
													guidance:
														"Inspect lifecycle evidence before continuing.",
												},
							sandboxCleanup,
							workspaceCleanup,
							truncated: run.result?.result.truncated ?? false,
						};
						if (!isRunResult(result)) {
							throw new Error("reconciliation produced invalid result");
						}
						const execution: AttemptExecutionResult = {
							result,
							output: abandonmentPending ? "" : (run.result?.output ?? ""),
							sessionFile: abandonmentPending ? undefined : sessionFile,
							handoff: abandonmentPending ? undefined : run.result?.handoff,
							structuredOutput: result.structuredOutput,
							error:
								status === "abandoned"
									? "run permanently abandoned by operator"
									: status === "cleanup-blocked"
										? "external cleanup remains unproved"
										: "prior attempt was interrupted before terminal proof",
						};
						if (status === "abandoned") {
							await journal.append("run-abandoned", {
								attemptId: run.plan.attemptId,
								result,
							});
						} else {
							await journal.append("run-reconciled", {
								status,
								sandboxProcess,
								workspace,
							});
						}
						await journal.writeSnapshot(execution);
						run.journal = journal;
						run.result = execution;
						run.promise = Promise.resolve(execution);
						run.status = status;
						emit(runId, run.status);
						await settleHeldLease(run);
						return {
							run: {
								runId,
								attemptId: run.plan.attemptId,
								status,
								result: execution,
							},
							sandboxProcess,
							workspace,
						};
					} finally {
						await held.done();
					}
				},

				async abandon(runId) {
					return runExclusive(async () => {
						const run = ownedRun(runId);
						if (run.status !== "interrupted" || !run.result) {
							throw new Error(
								"only an interrupted run with terminal evidence can be abandoned",
							);
						}
						if (
							run.result.result.sandboxCleanup !== "proved" &&
							run.result.result.sandboxCleanup !== "not-needed"
						) {
							throw new Error(
								"run cleanup is unproved; reconcile before abandoning",
							);
						}
						const lease = await acquireRunLease({
							root: path.join(options.root, "leases"),
							runId,
						});
						try {
							const journal = await RunJournal.open(
								path.join(options.root, "runs"),
								runId,
								lease,
							);
							await assertDurableStatus(journal, "interrupted");
							const previous = run.result.result;
							await journal.append("run-abandoning", {
								attemptId: run.plan.attemptId,
							});
							const pendingResult: RunResult = {
								runId,
								status: "cleanup-blocked",
								usage: previous.usage,
								usageComplete: previous.usageComplete,
								runtimeMs: previous.runtimeMs,
								failure: {
									code: "workspace",
									origin: "service",
									retry: "reconcile",
									message: "Operator abandonment is awaiting cleanup proof",
									guidance: "Reconcile cleanup to finish abandonment.",
								},
								sandboxCleanup: previous.sandboxCleanup,
								workspaceCleanup: sharesLiveCheckout(run.plan)
									? "not-needed"
									: "unknown",
								truncated: previous.truncated,
							};
							const pendingExecution: AttemptExecutionResult = {
								result: pendingResult,
								output: "",
								sessionFile: undefined,
								handoff: undefined,
								structuredOutput: undefined,
								error: "operator abandonment is awaiting cleanup proof",
							};
							run.journal = journal;
							run.result = pendingExecution;
							run.promise = Promise.resolve(pendingExecution);
							run.status = "cleanup-blocked";
							emit(runId, run.status);
							try {
								await releaseRunWorktrees(run, lease);
							} catch (error) {
								const blocked: RunResult = {
									runId,
									status: "cleanup-blocked",
									usage: previous.usage,
									usageComplete: previous.usageComplete,
									runtimeMs: previous.runtimeMs,
									failure: {
										code: "workspace",
										origin: "workspace",
										retry: "reconcile",
										message:
											"Operator abandonment could not prove workspace cleanup",
										guidance:
											"Inspect or preserve retained work, then reconcile cleanup.",
									},
									sandboxCleanup: previous.sandboxCleanup,
									workspaceCleanup: "unknown",
									truncated: previous.truncated,
								};
								const execution: AttemptExecutionResult = {
									result: blocked,
									output: "",
									sessionFile: undefined,
									handoff: undefined,
									structuredOutput: undefined,
									error: "operator abandonment requires reconciliation",
								};
								await journal.writeSnapshot(execution);
								run.journal = journal;
								run.result = execution;
								run.promise = Promise.resolve(execution);
								run.status = "cleanup-blocked";
								emit(runId, run.status);
								throw error;
							}
							const transitioned = transitionRunStatus("interrupted", {
								type: "abandon",
								sandboxCleanup: previous.sandboxCleanup,
								workspaceCleanup: sharesLiveCheckout(run.plan)
									? "not-needed"
									: "proved",
							});
							if (transitioned !== "abandoned") {
								throw new Error("cleanup proof did not permit abandonment");
							}
							const result: RunResult = {
								runId,
								status: "abandoned",
								usage: previous.usage,
								usageComplete: previous.usageComplete,
								runtimeMs: previous.runtimeMs,
								failure: {
									code: "operator-abandoned",
									origin: "operator",
									retry: "never",
									message: "Operator permanently abandoned the interrupted run",
									guidance: "Inspect retained journal evidence if needed.",
								},
								sandboxCleanup: previous.sandboxCleanup,
								workspaceCleanup: sharesLiveCheckout(run.plan)
									? "not-needed"
									: "proved",
								truncated: previous.truncated,
							};
							if (!isRunResult(result)) {
								throw new Error(
									"abandonment produced invalid terminal evidence",
								);
							}
							const execution: AttemptExecutionResult = {
								result,
								output: "",
								sessionFile: undefined,
								handoff: undefined,
								structuredOutput: undefined,
								error: "run permanently abandoned by operator",
							};
							await journal.append("run-abandoned", {
								attemptId: run.plan.attemptId,
								result,
							});
							run.journal = journal;
							run.result = execution;
							run.promise = Promise.resolve(execution);
							run.status = "abandoned";
							delete run.control;
							emit(runId, run.status);
							await journal.writeSnapshot(execution);
							return {
								runId,
								attemptId: run.plan.attemptId,
								status: run.status,
							};
						} finally {
							await lease.release();
						}
					});
				},

				async release(runId) {
					return runExclusive(async () => {
						const run = ownedRun(runId);
						if (
							run.status === "active" ||
							run.status === "stopping" ||
							run.status === "interrupted"
						) {
							throw new Error(
								run.status === "interrupted"
									? "abandon an interrupted run to release its recovery workspace"
									: "active run cannot release its workspace",
							);
						}
						const held = await holdRunLease(run);
						const lease = held.lease;
						try {
							const journal = await RunJournal.open(
								path.join(options.root, "runs"),
								runId,
								lease,
							);
							await assertDurableStatus(journal, run.status);
							const abandonmentPending = hasPendingAbandonment(
								await journal.readEvents(),
							);
							await releaseRunWorktrees(run, lease);
							let nextExecution = run.result;
							if (run.result) {
								const previous = run.result.result;
								let result: RunResult = abandonmentPending
									? previous
									: {
											...previous,
											workspaceCleanup: sharesLiveCheckout(run.plan)
												? "not-needed"
												: "proved",
										};
								if (
									!abandonmentPending &&
									result.status === "cleanup-blocked" &&
									(result.sandboxCleanup === "proved" ||
										result.sandboxCleanup === "not-needed")
								) {
									result = { ...result, status: "failed" };
								}
								if (!isRunResult(result))
									throw new Error("release produced invalid result");
								nextExecution = {
									...run.result,
									result,
									...(result.status === "abandoned"
										? {
												output: "",
												sessionFile: undefined,
												handoff: undefined,
												structuredOutput: undefined,
												error: "run permanently abandoned by operator",
											}
										: {}),
								};
							}
							await journal.append("run-released", {
								workspace: run.plan.workspace.mode,
							});
							if (nextExecution) await journal.writeSnapshot(nextExecution);
							run.journal = journal;
							if (nextExecution) {
								run.result = nextExecution;
								run.status = nextExecution.result.status;
								run.promise = Promise.resolve(nextExecution);
								emit(runId, run.status);
							}
							await settleHeldLease(run);
							return {
								runId,
								attemptId: run.plan.attemptId,
								status: run.status,
							};
						} finally {
							await held.done();
						}
					});
				},

				async pin(runId, reason) {
					ownedRun(runId);
					return retention.pin(owner.id, runId, reason);
				},

				async unpin(runId) {
					ownedRun(runId);
					return retention.unpin(owner.id, runId);
				},

				async exportArtifact(runId, ref, maxBytes) {
					const run = ownedRun(runId);
					return run.artifacts.export(
						ref,
						maxBytes ?? run.plan.limits.outputBytes,
					);
				},

				async exportHandoff(runId, exportOptions = {}) {
					return runExclusive(async () => {
						const run = ownedRun(runId);
						if (!HANDOFF_EXPORT_STATUSES.includes(run.status)) {
							throw new Error(
								`handoff export requires a durable terminal run; run is ${run.status}`,
							);
						}
						const handoff = run.result?.handoff;
						if (!handoff?.handoffCommit) {
							throw new Error("run has no handoff commit to export");
						}
						const held = await holdRunLease(run);
						const lease = held.lease;
						try {
							const journal = await RunJournal.open(
								path.join(options.root, "runs"),
								runId,
								lease,
							);
							await assertDurableStatus(journal, run.status);
							const record = await readWorktreeRecord(
								path.join(
									options.root,
									"workspace",
									"records",
									`${handoff.attemptId}.json`,
								),
							);
							if (
								record.runId !== runId ||
								record.attemptId !== handoff.attemptId ||
								record.handoffCommit !== handoff.handoffCommit ||
								record.baselineHead !== handoff.baselineHead ||
								record.handoffRef !== handoffRefName(runId, handoff.attemptId)
							) {
								throw new Error("durable handoff identity mismatch");
							}
							const exported = await exportWorktreeHandoff(record, {
								lease,
								...(exportOptions.maxBytes === undefined
									? {}
									: { maxBytes: exportOptions.maxBytes }),
							});
							await journal.append("handoff-exported", {
								ref: exported.ref,
								...(exportOptions.maxBytes === undefined
									? {}
									: { maxBytes: exportOptions.maxBytes }),
							});
							run.journal = journal;
							return exported;
						} finally {
							await held.done();
						}
					});
				},

				async interrupt(runId) {
					const run = ownedRun(runId);
					if (run.status === "active") {
						run.status = "stopping";
						emit(runId, run.status);
						run.abort.abort("caller-interrupt");
					}
					return {
						runId,
						attemptId: run.plan.attemptId,
						status: run.status,
					};
				},
			};
		},
	};
}
