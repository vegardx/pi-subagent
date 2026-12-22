import type { AgentLaunchPlan } from "../../src/launch-contracts.js";
import type { DiscoveredAgent } from "../../src/preflight/agents.js";
import { canonicalSha256 } from "../../src/preflight/canonical.js";
import {
	type GondolinAttemptSandbox,
	GUEST_ROOTFS_POLICY,
} from "../../src/sandbox/gondolin.js";

const hash = "a".repeat(64);

export function attemptPlan(options: {
	runId: string;
	attemptTimeoutMs: number;
	outputSchema?: unknown;
}): AgentLaunchPlan {
	const draft = {
		schema: "pi-subagent-launch" as const,
		contractRevision: 13 as const,
		operationId: "operation",
		ownerId: "owner",
		runId: options.runId,
		attemptId: "attempt_deadline",
		agent: "worker",
		agentDisplayName: "Worker",
		agentPrompt: "Worker prompt",
		agentSource: "/agent",
		agentSha256: hash,
		agentScope: "global" as const,
		task: { goal: "goal", context: [], instructions: ["instruction"] },
		contextMode: "fresh" as const,
		model: {
			provider: "github-copilot",
			id: "gpt-5.6-luna",
			thinking: "low" as const,
		},
		modelSource: "request" as const,
		modelAdmission: "exact" as const,
		cwd: "/workspace" as const,
		tools: ["read"],
		preloadSkills: [],
		contextScopes: [],
		resources: [
			{
				kind: "agent" as const,
				name: "worker",
				source: "/agent",
				sha256: hash,
			},
			{ kind: "tool" as const, name: "read", source: "builtin", sha256: hash },
		],
		workspace: {
			mode: "read-only" as const,
			hostPathSha256: hash,
			baselineSha256: hash,
		},
		sandbox: {
			backend: "gondolin" as const,
			packageVersion: "0.14.0",
			imageSha256: hash,
			mountPolicySha256: hash,
			networkPolicySha256: hash,
			capacityPolicySha256: hash,
			rootfsPolicySha256: hash,
			memoryBytes: 1024 * 1024 * 1024,
			guestDiskBytes: 1024,
			workspaceWriteBytes: 0,
		},
		...(options.outputSchema === undefined
			? {}
			: { outputSchema: options.outputSchema }),
		network: {
			mode: "public-egress" as const,
			blockInternalRanges: true as const,
		},
		limits: {
			cumulativeRuntimeMs: 60_000,
			attemptTimeoutMs: options.attemptTimeoutMs,
			totalTokens: 10_000,
			cost: 1,
			outputBytes: 1024,
			workspaceWriteBytes: 0,
			retries: 0,
			resumes: 0,
		},
	};
	return { ...draft, identitySha256: canonicalSha256(draft) };
}

export const attemptAgent: DiscoveredAgent = {
	name: "worker",
	displayName: "Worker",
	source: "/agent",
	sha256: hash,
	defaultModel: {
		provider: "github-copilot",
		id: "gpt-5.6-luna",
		thinking: "low",
	},
	allowedModels: ["github-copilot/gpt-5.6-luna:low"],
	tools: ["read"],
	preloadSkills: [],
	contextScopes: [],
	workspaceModes: ["read-only"],
	limitCeiling: attemptPlan({ runId: "run", attemptTimeoutMs: 1_000 }).limits,
	memoryCeilingBytes: 1024 * 1024 * 1024,
	prompt: "Worker prompt",
	scope: "global",
};

/** A sandbox that is ready at once and has no VM behind it. */
export function fakeSandbox(): GondolinAttemptSandbox {
	let closed = false;
	const close = async () => {
		closed = true;
	};
	return {
		record: {
			backend: "gondolin",
			packageVersion: "0.14.0",
			vmId: "vm-deadline",
			hostPid: 1,
			hostProcessIdentity:
				{} as GondolinAttemptSandbox["record"]["hostProcessIdentity"],
			capacityLeaseId: "lease",
			capacitySlot: 0,
			workspace: "/workspace",
			readOnly: true,
			memory: "1024M",
			cpus: 1,
			rootfs: GUEST_ROOTFS_POLICY,
			dependencies: { bound: [], skipped: [] },
			boot: { mode: "cold", warmup: "disabled" },
			startedAt: new Date().toISOString(),
		},
		vm: {} as GondolinAttemptSandbox["vm"],
		tools: {} as GondolinAttemptSandbox["tools"],
		writeBudget: undefined,
		isClosed: () => closed,
		close,
		cancel: close,
	};
}
