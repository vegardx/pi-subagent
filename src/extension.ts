import { randomUUID } from "node:crypto";
import { realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	type EventBus,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { resolveDelegationCeiling } from "./ceiling-provider.js";
import { createSubagentRuntimeContract } from "./contracts.js";
import {
	DEFAULT_MAX_TASK_COST,
	DEFAULT_MEMORY_BYTES,
	type ExactModelRequest,
	INHERIT_MODEL,
	MAX_MEMORY_BYTES,
	MEMORY_GRANULARITY_BYTES,
	MIN_MEMORY_BYTES,
} from "./launch-contracts.js";
import { type DiscoveredAgent, discoverAgents } from "./preflight/agents.js";
import { canonicalSha256 } from "./preflight/canonical.js";
import { MODEL_INHERIT_REFUSAL } from "./preflight/compile.js";
import { discoverWebHostTools } from "./runtime/host-tools.js";
import {
	isRunAction,
	RUN_ACTIONS,
	type RunAction,
	type RunSummary,
	type SubagentService,
} from "./service.js";
import { registerSubagentServiceProvider } from "./service-provider.js";
import { resolveSessionModel } from "./session-model-provider.js";
import { readSubagentSettings } from "./settings.js";
import { attachSubagentDockBridge } from "./ui/dock-adapter.js";
import { formatBytes } from "./ui/format.js";
import {
	attentionWidgetLines,
	type InspectorAction,
	type InspectorState,
	showRetentionReport,
	showSubagentInspector,
} from "./ui/inspector.js";

export const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];
export const THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
] as const;
export const MUTATING_TOOLS = new Set(["write", "edit", "bash"]);
const OPERATOR_SUBCOMMANDS = [
	"list",
	"show",
	"status",
	"logs",
	"wait",
	...RUN_ACTIONS,
	"prune",
];

/** Run actions whose `/subagents` invocation accepts trailing free text. */
export const TEXT_ACTIONS: readonly RunAction[] = [
	"steer",
	"follow-up",
	"pin",
	"export-output",
	"export-handoff",
];

/** Run actions that ask the operator to confirm whenever the seat has a UI. */
export const CONFIRMED_ACTIONS: readonly RunAction[] = [
	"stop",
	"retry",
	"resume",
	"release-workspace",
	"abandon",
];

export const DEFAULT_ATTEMPT_TIMEOUT_MS = 600_000;
export const MAX_CUMULATIVE_RUNTIME_MS = 3_600_000;

/** Authority ceiling the tool grants its ephemeral agent. */
export const SUBAGENT_LIMIT_CEILING = Object.freeze({
	totalTokens: 10_000_000,
	cost: DEFAULT_MAX_TASK_COST,
	outputBytes: 1024 * 1024,
	workspaceWriteBytes: 512 * 1024 * 1024,
	retries: 1,
	resumes: 1,
});

const parameters = Type.Object({
	agent: Type.String({ minLength: 1, maxLength: 128 }),
	task: Type.String({ minLength: 1, maxLength: 16 * 1024 }),
	contextMode: Type.Optional(StringEnum(["fresh", "fork"] as const)),
	model: Type.Optional(
		Type.String({
			minLength: 3,
			maxLength: 512,
			description:
				'"provider/model", or "inherit" for the model this session is running on. Defaults to the seat\'s current model.',
		}),
	),
	thinking: Type.Optional(StringEnum(THINKING_LEVELS)),
	tools: Type.Optional(
		Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
			maxItems: 16,
			uniqueItems: true,
		}),
	),
	preloadSkills: Type.Optional(
		Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
			maxItems: 16,
			uniqueItems: true,
		}),
	),
	contextScopes: Type.Optional(
		Type.Array(StringEnum(["global", "project"] as const), {
			maxItems: 2,
			uniqueItems: true,
		}),
	),
	timeoutMs: Type.Optional(
		Type.Integer({ minimum: 1_000, maximum: 3_600_000 }),
	),
	memoryBytes: Type.Optional(
		Type.Integer({
			minimum: MIN_MEMORY_BYTES,
			maximum: MAX_MEMORY_BYTES,
			multipleOf: MEMORY_GRANULARITY_BYTES,
			description:
				"Guest VM memory in bytes: 1 GiB to 4 GiB in 64 MiB steps. Defaults to 1 GiB, right for nearly all tasks; raise it only for memory-heavy work.",
		}),
	),
	blocking: Type.Optional(
		Type.Boolean({
			description:
				"Wait synchronously for the subagent to finish before returning. Defaults to false so the main session stays free while the subagent runs live in the background.",
		}),
	),
});

function resolveThinking(
	value: string | undefined,
	ctx: ExtensionContext,
): ExactModelRequest["thinking"] {
	const candidate = value ?? ctx.thinkingLevel ?? "medium";
	if (candidate === "max") {
		throw new Error("The subagent contract does not support max thinking.");
	}
	if (
		!THINKING_LEVELS.includes(candidate as (typeof THINKING_LEVELS)[number])
	) {
		throw new Error(`Unsupported thinking level: ${candidate}`);
	}
	return candidate as ExactModelRequest["thinking"];
}

/**
 * The model the host says this session is running on. The tool builds its own
 * ephemeral definition, so it resolves an inherited model at the call and pins
 * the exact answer; no provider, or a provider with nothing to give, refuses.
 */
function inheritedSessionModel(events: EventBus): ExactModelRequest {
	const inherited = resolveSessionModel(events);
	if (!inherited) throw new Error(MODEL_INHERIT_REFUSAL);
	return inherited;
}

function parseModel(
	value: string | undefined,
	ctx: ExtensionContext,
): { provider: string; id: string } {
	if (!value) {
		if (!ctx.model) throw new Error("No active model is available.");
		return { provider: ctx.model.provider, id: ctx.model.id };
	}
	if (value === INHERIT_MODEL) {
		throw new Error("Model must use provider/model syntax.");
	}
	const separator = value.indexOf("/");
	if (separator < 1 || separator === value.length - 1) {
		throw new Error("Model must use provider/model syntax.");
	}
	return {
		provider: value.slice(0, separator),
		id: value.slice(separator + 1),
	};
}

export async function discoverExtensionAgents(
	ctx: ExtensionContext,
	agentDir = getAgentDir(),
): Promise<Map<string, DiscoveredAgent>> {
	return discoverAgents([
		{
			scope: "global",
			directory: path.join(agentDir, "agents"),
			trusted: true,
		},
		...(ctx.isProjectTrusted()
			? [
					{
						scope: "project" as const,
						directory: path.join(ctx.cwd, CONFIG_DIR_NAME, "agents"),
						trusted: true,
					},
				]
			: []),
	]);
}

export default function piSubagentExtension(pi: ExtensionAPI): void {
	// Read before anything registers: the published contract reports maxSlots,
	// and an invalid settings file refuses the extension instead of guessing.
	const settings = readSubagentSettings(getAgentDir());
	const runtimeContract = createSubagentRuntimeContract({
		maxSlots: settings.maxSlots,
	});
	const agents = new Map<string, DiscoveredAgent>();
	let modelRuntime: ModelRuntime | undefined;
	let service: SubagentService | undefined;
	let servicePromise: Promise<SubagentService> | undefined;
	let widgetUnsubscribe: (() => void) | undefined;
	let dockUnsubscribe: (() => void) | undefined;
	let dockMounted = false;
	const sessionRunIds = new Set<string>();
	let active = true;

	async function ensureService(
		ctx: ExtensionContext,
	): Promise<SubagentService> {
		if (!active) throw new Error("pi-subagent extension runtime is inactive");
		if (service) return service;
		servicePromise ??= (async () => {
			const discovered = await discoverExtensionAgents(ctx);
			for (const [name, agent] of discovered) agents.set(name, agent);
			const serviceModule = await import("./service.js");
			const created = await serviceModule.createSubagentService({
				root: path.join(getAgentDir(), "subagents", "service"),
				agents,
				events: pi.events,
				resolveHostTools: () => discoverWebHostTools(pi.events),
				agentDir: getAgentDir(),
				isProjectTrusted: (cwd) => cwd === ctx.cwd && ctx.isProjectTrusted(),
				onNotice: (message) => operatorOutput(ctx, message, "warning"),
				async loadExecution() {
					const [gondolin, capacityModule, sandboxModule, checkpointModule] =
						await Promise.all([
							import("@earendil-works/gondolin"),
							import("./sandbox/capacity.js"),
							import("./sandbox/gondolin.js"),
							import("./sandbox/checkpoints.js"),
						]);
					modelRuntime = await ModelRuntime.create();
					for (const providerId of ctx.modelRegistry.getRegisteredProviderIds()) {
						const provider =
							ctx.modelRegistry.getRegisteredNativeProvider(providerId) ??
							ctx.modelRegistry.getProvider(providerId);
						if (provider) modelRuntime.registerNativeProvider(provider);
					}
					if (ctx.model) {
						const provider = ctx.modelRegistry.getProvider(ctx.model.provider);
						if (provider) modelRuntime.registerNativeProvider(provider);
					}
					// The image is pinned by ref: the default selector resolves a locally
					// cached `latest` that never refreshes, so it can predate the
					// installed Gondolin.
					const image = await gondolin.ensureImageSelector(
						sandboxModule.GUEST_IMAGE_SELECTOR,
					);
					const manifest = gondolin.loadAssetManifest(image.assetDir);
					if (!manifest?.buildId) {
						throw new Error("Gondolin image manifest is unavailable.");
					}
					// Host memory exposure is slots x per-run memoryBytes. With the
					// default sixteen slots that is 16 GiB of guest memory at the 1 GiB
					// default and 64 GiB at the 4 GiB per-run ceiling; there is no
					// separate total-memory budget.
					const capacity = await capacityModule.createVmCapacityManager({
						root: path.join(getAgentDir(), "subagents", "capacity"),
						maxSlots: runtimeContract.capacity.maxSlots,
					});
					return {
						modelRuntime,
						capacity,
						warmCheckpoints: {
							store: new checkpointModule.WarmCheckpointStore({
								root: path.join(getAgentDir(), "subagents", "checkpoints"),
							}),
							guestAssetBuildId: manifest.buildId,
						},
						sandbox: {
							packageVersion: sandboxModule.GONDOLIN_VERSION,
							imageSha256: canonicalSha256(manifest.checksums),
							mountPolicySha256: canonicalSha256(
								sandboxModule.GUEST_MOUNT_POLICY,
							),
							networkPolicySha256: canonicalSha256({
								mode: "public-egress",
								blockInternalRanges: true,
								allowWebSockets: false,
							}),
							capacityPolicySha256: canonicalSha256({
								basePort: capacity.basePort,
								maxSlots: capacity.maxSlots,
							}),
							rootfsPolicySha256: canonicalSha256(
								sandboxModule.GUEST_ROOTFS_POLICY,
							),
							guestDiskBytes: sandboxModule.GUEST_ROOTFS_POLICY.sizeBytes,
						},
					};
				},
			});
			if (!active) {
				await created.shutdown();
				throw new Error("pi-subagent extension runtime became inactive");
			}
			service = created;
			return created;
		})().catch((error) => {
			servicePromise = undefined;
			throw error;
		});
		return servicePromise;
	}

	const unregisterServiceProvider = registerSubagentServiceProvider(
		pi.events,
		runtimeContract,
		ensureService,
	);

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		sessionRunIds.clear();
		dockUnsubscribe?.();
		dockUnsubscribe = undefined;
		widgetUnsubscribe?.();
		widgetUnsubscribe = undefined;
		try {
			const runtime = await ensureService(ctx);
			const repositoryRoot = await currentRepositoryRoot(ctx);
			const refreshFallbackWidget = async () => {
				if (dockMounted) {
					ctx.ui.setWidget("pi-subagent", undefined);
					return;
				}
				const page = await runtime.listRuns({
					...(repositoryRoot ? { repositoryRoot } : {}),
					statuses: ["active", "stopping", "interrupted", "cleanup-blocked"],
					limit: 100,
				});
				ctx.ui.setWidget("pi-subagent", attentionWidgetLines(page.runs), {
					placement: "belowEditor",
				});
			};
			dockUnsubscribe = attachSubagentDockBridge({
				events: pi.events,
				service: runtime,
				ctx,
				sessionOwnerId: `pi-session:${ctx.sessionManager.getSessionId()}`,
				getTrackedRunIds: () => sessionRunIds,
				onDockPresenceChange(mounted) {
					dockMounted = mounted;
					void refreshFallbackWidget();
				},
			});
			await refreshFallbackWidget();
			widgetUnsubscribe = runtime.subscribe(() => void refreshFallbackWidget());
		} catch {
			ctx.ui.setWidget("pi-subagent", undefined);
		}
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		active = false;
		unregisterServiceProvider();
		dockUnsubscribe?.();
		dockUnsubscribe = undefined;
		dockMounted = false;
		sessionRunIds.clear();
		widgetUnsubscribe?.();
		widgetUnsubscribe = undefined;
		ctx.ui.setWidget("pi-subagent", undefined);
		const pendingService = servicePromise;
		if (service) await service.shutdown();
		else await pendingService?.catch(() => undefined);
		service = undefined;
		servicePromise = undefined;
		modelRuntime = undefined;
	});

	function operatorOutput(
		ctx: ExtensionContext,
		message: string,
		level: "info" | "warning" | "error" = "info",
	): void {
		if (ctx.mode === "print") console.log(message);
		else ctx.ui.notify(message, level);
	}

	async function currentRepositoryRoot(
		ctx: ExtensionContext,
	): Promise<string | undefined> {
		const result = await pi.exec("git", ["rev-parse", "--show-toplevel"], {
			cwd: ctx.cwd,
			timeout: 5000,
		});
		if (result.code !== 0) return undefined;
		return realpath(result.stdout.trim());
	}

	async function resolveRun(
		runtime: SubagentService,
		prefix: string,
		repositoryRoot?: string,
	): Promise<RunSummary> {
		const matches: RunSummary[] = [];
		let cursor: string | undefined;
		do {
			const page = await runtime.listRuns({
				...(repositoryRoot ? { repositoryRoot } : {}),
				limit: 100,
				...(cursor ? { cursor } : {}),
			});
			matches.push(...page.runs.filter((run) => run.runId.startsWith(prefix)));
			cursor = page.nextCursor;
		} while (cursor && matches.length < 2);
		if (matches.length === 0) throw new Error(`Run not found: ${prefix}`);
		if (matches.length > 1)
			throw new Error(`Run prefix is ambiguous: ${prefix}`);
		const match = matches[0];
		if (!match) throw new Error(`Run not found: ${prefix}`);
		return match;
	}

	function ownerClient(
		runtime: SubagentService,
		run: RunSummary,
		ctx: ExtensionContext,
	) {
		const parentSessionFile = ctx.sessionManager.getSessionFile();
		return runtime.forOwner({
			id: run.ownerId,
			...(run.ownerId === `pi-session:${ctx.sessionManager.getSessionId()}`
				? {
						parentSessionId: ctx.sessionManager.getSessionId(),
						...(parentSessionFile ? { parentSessionFile } : {}),
					}
				: {}),
		});
	}

	async function performAction(
		action: InspectorAction,
		run: RunSummary,
		ctx: ExtensionContext,
		runtime: SubagentService,
		providedText?: string,
		confirmed = false,
	): Promise<void> {
		const client = ownerClient(runtime, run, ctx);
		if (!confirmed && CONFIRMED_ACTIONS.includes(action)) {
			const descriptions: Record<string, string> = {
				stop: "The active model session will stop and its VM will close.",
				retry: "A new attempt and fresh VM will consume remaining budgets.",
				resume: "The retained Pi session will continue in a fresh VM.",
				"release-workspace":
					"The verified worktree and reservation branch will be removed.",
				abandon:
					"Resume and retry will be permanently disabled; verified retained workspace resources will be released.",
			};
			if (
				ctx.hasUI &&
				!(await ctx.ui.confirm(
					`${action} ${run.agentDisplayName}?`,
					descriptions[action] ?? "Continue?",
				))
			) {
				return;
			}
		}
		if (action === "steer" || action === "follow-up") {
			const text =
				providedText ??
				(action === "steer"
					? await ctx.ui.input("Steer active run", "Instruction")
					: await ctx.ui.editor("Queue follow-up", ""));
			if (!text?.trim()) return;
			const input = { operationId: randomUUID(), text: text.trim() };
			const receipt =
				action === "steer"
					? await client.steer(run.runId, input)
					: await client.followUp(run.runId, input);
			operatorOutput(ctx, `${action}: ${receipt.state}`);
			return;
		}
		if (action === "export-output") {
			const inspection = await runtime.inspectRun(run.runId);
			const ref = inspection.result?.result.output;
			if (!ref) throw new Error("run has no output artifact");
			const destination =
				providedText ??
				(ctx.hasUI
					? await ctx.ui.input(
							"Export output artifact",
							path.join(ctx.cwd, `${run.agentDisplayName}-output.txt`),
						)
					: undefined);
			if (!destination?.trim()) {
				if (!ctx.hasUI) {
					throw new Error(
						"export-output requires a destination path in non-interactive mode",
					);
				}
				return;
			}
			const target = path.resolve(ctx.cwd, destination.trim());
			if (
				ctx.hasUI &&
				!(await ctx.ui.confirm(
					"Export artifact?",
					`${ref.bytes} bytes (${ref.mediaType}) will be written to ${target}. Existing content will be replaced.`,
				))
			) {
				return;
			}
			const artifact = await client.exportArtifact(run.runId, ref);
			await writeFile(target, artifact.content, { flag: "w" });
			operatorOutput(ctx, `Exported ${target}.`);
			return;
		}
		if (action === "export-handoff") {
			const destination =
				providedText ??
				(ctx.hasUI
					? await ctx.ui.input(
							"Export handoff patch",
							path.join(ctx.cwd, `${run.agentDisplayName}-handoff.patch`),
						)
					: undefined);
			if (!destination?.trim()) {
				if (!ctx.hasUI) {
					throw new Error(
						"export-handoff requires a destination path in non-interactive mode",
					);
				}
				return;
			}
			const target = path.resolve(ctx.cwd, destination.trim());
			if (
				ctx.hasUI &&
				!(await ctx.ui.confirm(
					"Export handoff patch?",
					`The verified git-format-patch handoff will be written to ${target}. Existing content will be replaced.`,
				))
			) {
				return;
			}
			const handoff = await client.exportHandoff(run.runId);
			await writeFile(target, handoff.content, { flag: "w" });
			operatorOutput(
				ctx,
				`Exported ${target} (${handoff.ref.bytes} bytes, sha256 ${handoff.ref.sha256}).`,
			);
			return;
		}
		if (action === "stop") await client.interrupt(run.runId);
		else if (action === "retry") await client.retry(run.runId);
		else if (action === "resume") await client.resume(run.runId);
		else if (action === "reconcile") await client.reconcile(run.runId);
		else if (action === "release-workspace") await client.release(run.runId);
		else if (action === "abandon") await client.abandon(run.runId);
		else if (action === "pin") {
			const reason =
				providedText ??
				(ctx.hasUI
					? await ctx.ui.input("Protect from pruning", "Reason (optional)")
					: "");
			if (reason === undefined) return;
			await client.pin(run.runId, reason.trim() || "operator pin");
		} else if (action === "unpin") {
			await client.unpin(run.runId);
		}
		operatorOutput(ctx, `${action} accepted for ${run.runId}.`);
	}

	async function retention(
		ctx: ExtensionContext,
		runtime: SubagentService,
		apply = false,
	): Promise<void> {
		const preview = await runtime.prune({ dryRun: true });
		const summary = `${preview.selected.length} run(s), ${formatBytes(preview.selected.reduce((total, run) => total + run.bytes, 0))}; ${preview.protected.length} protected.`;
		if (!apply) {
			if (ctx.mode !== "tui") {
				operatorOutput(
					ctx,
					`Retention dry run: ${summary}`,
					preview.selected.length ? "warning" : "info",
				);
				return;
			}
			apply = (await showRetentionReport({ ctx, report: preview })) === "apply";
			if (!apply) return;
		}
		if (
			ctx.hasUI &&
			!(await ctx.ui.confirm(
				"Apply subagent retention?",
				`${summary} Selected state moves to recoverable trash.`,
			))
		) {
			return;
		}
		const report = await runtime.prune({ dryRun: false });
		operatorOutput(
			ctx,
			`Pruned ${report.pruned.length} run(s), ${formatBytes(report.pruned.reduce((total, run) => total + run.bytes, 0))}.`,
		);
	}

	async function inspector(
		ctx: ExtensionContext,
		initialState?: Partial<InspectorState>,
	): Promise<void> {
		const runtime = await ensureService(ctx);
		const repositoryRoot = await currentRepositoryRoot(ctx);
		if (ctx.mode !== "tui") {
			if (initialState?.view === "detail" && initialState.selectedRunId) {
				const detail = await runtime.inspectRun(initialState.selectedRunId);
				operatorOutput(
					ctx,
					[
						`${detail.summary.status.padEnd(15)} ${detail.summary.runId}`,
						`agent: ${detail.summary.agentDisplayName}`,
						`goal: ${detail.summary.goalPreview}`,
						`model: ${detail.plan.model.provider}/${detail.plan.model.id}:${detail.plan.model.thinking}`,
						`workspace: ${detail.summary.workspaceMode}${detail.summary.retainedWorktree ? " retained" : ""}`,
						`attempts: ${detail.attempts.length}`,
						...(detail.result
							? [
									`runtime: ${detail.result.result.runtimeMs} ms`,
									...(detail.result.result.failure
										? [
												`failure: ${detail.result.result.failure.code} (${detail.result.result.failure.retry})`,
												`guidance: ${detail.result.result.failure.guidance}`,
											]
										: []),
								]
							: []),
					].join("\n"),
				);
				return;
			}
			const page = await runtime.listRuns({
				...(initialState?.allProjects || !repositoryRoot
					? {}
					: { repositoryRoot }),
				...(initialState?.statuses ? { statuses: initialState.statuses } : {}),
				...(initialState?.search?.trim()
					? { search: initialState.search.trim() }
					: {}),
				limit: 20,
			});
			operatorOutput(
				ctx,
				page.runs.length
					? page.runs
							.map(
								(run) =>
									`${run.status.padEnd(15)} ${run.runId} ${run.agentDisplayName}`,
							)
							.join("\n")
					: "No subagent runs.",
			);
			return;
		}
		let state: Partial<InspectorState> = initialState ?? {};
		for (;;) {
			const intent = await showSubagentInspector({
				ctx,
				service: runtime,
				...(repositoryRoot ? { repositoryRoot } : {}),
				initialState: state,
			});
			state = intent.state;
			if (intent.type === "close") return;
			if (intent.type === "search") {
				const search = await ctx.ui.input(
					"Search subagent runs",
					intent.state.search ?? "",
				);
				if (search !== undefined) state = { ...state, view: "runs", search };
				continue;
			}
			if (intent.type === "filter") {
				const filter = await ctx.ui.select("Filter subagent runs", [
					"All",
					"Ongoing",
					"Needs action",
					"Interrupted",
					"Cleanup blocked",
					"Terminal history",
				]);
				const filters: Record<string, RunSummary["status"][] | undefined> = {
					All: undefined,
					Ongoing: ["queued", "active", "stopping"],
					"Needs action": ["interrupted", "cleanup-blocked"],
					Interrupted: ["interrupted"],
					"Cleanup blocked": ["cleanup-blocked"],
					"Terminal history": ["completed", "failed", "cancelled", "abandoned"],
				};
				if (filter) {
					const statuses = filters[filter];
					state = {
						...state,
						view: "runs",
						...(statuses ? { statuses } : {}),
					};
					if (!statuses) delete state.statuses;
				}
				continue;
			}
			if (intent.type === "retention") {
				await retention(ctx, runtime);
				continue;
			}
			try {
				await performAction(
					intent.action,
					intent.run,
					ctx,
					runtime,
					intent.text,
					intent.confirmed ?? false,
				);
			} catch (error) {
				ctx.ui.notify(
					error instanceof Error ? error.message : String(error),
					"error",
				);
			}
		}
	}

	pi.registerCommand("subagents", {
		description: "Inspect and control isolated subagent runs",
		getArgumentCompletions(prefix) {
			if (prefix.includes(" ")) return null;
			const matches = OPERATOR_SUBCOMMANDS.filter((command) =>
				command.startsWith(prefix),
			).map((command) => ({ value: command, label: command }));
			return matches.length ? matches : null;
		},
		async handler(args, ctx) {
			const [subcommand, runPrefix, ...rest] = args
				.trim()
				.split(/\s+/)
				.filter(Boolean);
			if (!subcommand) {
				await inspector(ctx);
				return;
			}
			const runtime = await ensureService(ctx);
			const repositoryRoot = await currentRepositoryRoot(ctx);
			if (subcommand === "list") {
				if (runPrefix && runPrefix !== "--all") {
					throw new Error("Usage: /subagents list [--all]");
				}
				await inspector(ctx, {
					allProjects: runPrefix === "--all",
					view: "runs",
				});
				return;
			}
			if (subcommand === "prune") {
				if (runPrefix && runPrefix !== "--apply") {
					throw new Error("Usage: /subagents prune [--apply]");
				}
				await retention(ctx, runtime, runPrefix === "--apply");
				return;
			}
			if (!runPrefix) throw new Error(`Run prefix required for ${subcommand}.`);
			const run = await resolveRun(runtime, runPrefix, repositoryRoot);
			if (subcommand === "show" || subcommand === "status") {
				if (rest.length)
					throw new Error(`Unexpected arguments for ${subcommand}.`);
				await inspector(ctx, { view: "detail", selectedRunId: run.runId });
				return;
			}
			if (subcommand === "logs") {
				if (rest.length) throw new Error("Unexpected arguments for logs.");
				const page = await runtime.runLogs(run.runId, { tail: 20 });
				operatorOutput(
					ctx,
					page.events
						.map(
							(event) =>
								`${event.sequence.toString().padStart(4)} ${event.timestamp} ${event.type}`,
						)
						.join("\n") || "No lifecycle events.",
				);
				return;
			}
			if (subcommand === "wait") {
				if (rest.length) throw new Error("Unexpected arguments for wait.");
				const result = await ownerClient(runtime, run, ctx).wait(run.runId);
				operatorOutput(ctx, `${run.runId}: ${result.result.status}`);
				return;
			}
			if (!isRunAction(subcommand)) {
				throw new Error(`Unknown subagents command: ${subcommand}`);
			}
			const action: InspectorAction = subcommand;
			if (!run.availableActions.includes(action)) {
				throw new Error(
					`${subcommand} is unavailable while the run is ${run.status}`,
				);
			}
			if (rest.length > 0 && !TEXT_ACTIONS.includes(action)) {
				throw new Error(`Unexpected arguments for ${subcommand}.`);
			}
			await performAction(
				action,
				run,
				ctx,
				runtime,
				TEXT_ACTIONS.includes(action) ? rest.join(" ") || undefined : undefined,
			);
		},
	});

	pi.registerShortcut("alt+s", {
		description:
			"Open the subagent inspector without interrupting active input",
		handler: inspector,
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description:
			'Run one native Pi subagent in a dedicated Gondolin VM. Models and credentials stay in the host Pi seat; tool effects are confined to a read-only checkout or private Git worktree. Runs in the background by default so the main session stays free and streams live progress to the dock, delivering its result automatically when finished; pass blocking: true only when you must wait synchronously. The host may bound what a delegation is allowed to do, and a launch outside that bound is refused with a message naming the workspace mode or tool that exceeds it. Pass model "inherit" to run the delegation on the model this session is using.',
		parameters,
		renderCall(args, theme) {
			const mode = args.blocking ? "blocking" : "background";
			return new Text(
				`${theme.fg("toolTitle", theme.bold("subagent"))} ${theme.fg("muted", args.agent)} ${theme.fg("dim", `(${mode})`)}`,
				0,
				0,
			);
		},
		renderResult(result, { expanded, isPartial }, theme) {
			const text = result.content.find((item) => item.type === "text");
			const content = text?.type === "text" ? text.text : "";
			const display = expanded
				? content
				: content.split("\n")[0] || (isPartial ? "active" : "completed");
			return new Text(
				`\n${theme.fg(isPartial ? "warning" : "success", display)}`,
				0,
				0,
			);
		},
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const runtime = await ensureService(ctx);
			const ceiling = resolveDelegationCeiling(pi.events);
			const inherited =
				params.model === INHERIT_MODEL
					? inheritedSessionModel(pi.events)
					: undefined;
			const model = inherited ?? parseModel(params.model, ctx);
			const selectedProvider = ctx.modelRegistry.getProvider(model.provider);
			if (selectedProvider)
				modelRuntime?.registerNativeProvider(selectedProvider);
			const thinking = resolveThinking(
				params.thinking ?? inherited?.thinking,
				ctx,
			);
			const tools = params.tools ?? READ_ONLY_TOOLS;
			const attemptTimeoutMs = params.timeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;
			const memoryBytes = params.memoryBytes ?? DEFAULT_MEMORY_BYTES;
			const cumulativeRuntimeMs = Math.min(
				MAX_CUMULATIVE_RUNTIME_MS,
				attemptTimeoutMs * 3,
			);
			const workspaceMode: "read-only" | "worktree" = tools.some((tool) =>
				MUTATING_TOOLS.has(tool),
			)
				? "worktree"
				: "read-only";
			const prompt = `You are the delegated Pi agent named ${params.agent}. Complete the bounded task using only the granted tools. Return a concise final answer.`;
			const agentIdentity = canonicalSha256({
				label: params.agent,
				prompt,
				model,
				thinking,
				tools,
				preloadSkills: params.preloadSkills ?? [],
				contextScopes: params.contextScopes ?? [],
				workspaceMode,
				timeoutMs: attemptTimeoutMs,
				memoryBytes,
			});
			const agent = {
				name: `dynamic-${agentIdentity.slice(0, 32)}`,
				displayName: params.agent,
				source: `<extension-agent:${agentIdentity}>`,
				sha256: agentIdentity,
				defaultModel: { ...model, thinking },
				allowedModels: [`${model.provider}/${model.id}:${thinking}`],
				tools: [...tools],
				preloadSkills: [...(params.preloadSkills ?? [])],
				contextScopes: [...(params.contextScopes ?? [])],
				workspaceModes: [workspaceMode],
				limitCeiling: {
					cumulativeRuntimeMs,
					attemptTimeoutMs,
					...SUBAGENT_LIMIT_CEILING,
				},
				memoryCeilingBytes: memoryBytes,
				prompt,
				scope: "builtin" as const,
			};
			agents.set(agent.name, agent);
			const parentSessionFile = ctx.sessionManager.getSessionFile();
			const client = runtime.forOwner({
				id: `pi-session:${ctx.sessionManager.getSessionId()}`,
				parentSessionId: ctx.sessionManager.getSessionId(),
				...(parentSessionFile ? { parentSessionFile } : {}),
			});
			signal?.throwIfAborted();
			const preflight = await client.preflight({
				operationId: `tool-${canonicalSha256({
					parentSessionId: ctx.sessionManager.getSessionId(),
					toolCallId,
				})}`,
				agent: agent.name,
				task: {
					goal: params.task,
					context: [],
					instructions: ["Complete the goal and report the result."],
				},
				contextMode: params.contextMode ?? "fresh",
				model: agent.defaultModel,
				tools,
				preloadSkills: [...(params.preloadSkills ?? [])],
				contextScopes: [...(params.contextScopes ?? [])],
				workspace: { mode: workspaceMode, cwd: ctx.cwd },
				...(ceiling ? { ceiling } : {}),
				memoryBytes,
				limits: agent.limitCeiling,
			});
			signal?.throwIfAborted();
			const receipt = await client.launch(
				preflight.preflightId,
				preflight.identitySha256,
			);
			sessionRunIds.add(receipt.runId);
			const isBlocking = params.blocking === true;

			if (!isBlocking) {
				// Deliver the finished result back to the main session automatically
				// without holding the current turn hostage.
				void client
					.wait(receipt.runId)
					.then((execution) => {
						if (!active) return;
						const status = execution.result.status;
						const header =
							status === "completed"
								? `Subagent ${params.agent} (${receipt.runId}) completed.`
								: `Subagent ${params.agent} (${receipt.runId}) ended as ${status}.`;
						const handoffNote = execution.handoff
							? `\n\nWorktree handoff ready (ref: ${execution.handoff.handoffRef ?? "retained"}). Switch into this agent in the dock to inspect diff/export/release, or run /subagents export-handoff ${receipt.runId.slice(0, 8)} <path>.`
							: "";
						const body =
							status === "completed"
								? execution.output.trim()
								: (execution.error ??
									execution.result.failure?.guidance ??
									`Subagent ended as ${status}.`);
						pi.sendMessage(
							{
								customType: "subagent-result",
								content: `${header}\n\n${body}${handoffNote}`,
								display: true,
								details: {
									runId: receipt.runId,
									attemptId: receipt.attemptId,
									agent: params.agent,
									status,
									handoff: execution.handoff,
								},
							},
							{ triggerTurn: true, deliverAs: "followUp" },
						);
					})
					.catch((error) => {
						if (!active) return;
						pi.sendMessage(
							{
								customType: "subagent-result",
								content: `Subagent ${params.agent} (${receipt.runId}) failed: ${error instanceof Error ? error.message : String(error)}`,
								display: true,
								details: {
									runId: receipt.runId,
									attemptId: receipt.attemptId,
									agent: params.agent,
									status: "failed",
								},
							},
							{ triggerTurn: true, deliverAs: "followUp" },
						);
					});

				return {
					content: [
						{
							type: "text",
							text: `Started background subagent ${params.agent} (${receipt.runId}). It is streaming live in the dock and will deliver its result automatically when finished.`,
						},
					],
					details: {
						runId: receipt.runId,
						attemptId: receipt.attemptId,
						status: receipt.status,
						mode: "background",
					},
				};
			}

			onUpdate?.({
				content: [
					{
						type: "text",
						text: `Subagent ${params.agent} is active (${receipt.runId}).`,
					},
				],
				details: {
					runId: receipt.runId,
					attemptId: receipt.attemptId,
					status: receipt.status,
				},
			});
			const unsubLiveUpdate = runtime.subscribeLive((snap) => {
				if (snap.runId !== receipt.runId) return;
				onUpdate?.({
					content: [
						{
							type: "text",
							text: `Subagent ${params.agent}: ${snap.currentActivity}`,
						},
					],
					details: {
						runId: receipt.runId,
						attemptId: receipt.attemptId,
						status: "active",
						phase: snap.phase,
						activity: snap.currentActivity,
					},
				});
			});
			const onAbort = () => void client.interrupt(receipt.runId);
			signal?.addEventListener("abort", onAbort, { once: true });
			if (signal?.aborted) await client.interrupt(receipt.runId);
			try {
				const execution = await client.wait(receipt.runId);
				if (execution.result.status !== "completed") {
					throw new Error(
						execution.error ?? `Subagent ended as ${execution.result.status}.`,
					);
				}
				return {
					content: [{ type: "text", text: execution.output }],
					details: {
						runId: receipt.runId,
						attemptId: receipt.attemptId,
						result: execution.result,
						handoff: execution.handoff,
					},
					usage: {
						input: execution.result.usage.input,
						output: execution.result.usage.output,
						cacheRead: execution.result.usage.cacheRead,
						cacheWrite: execution.result.usage.cacheWrite,
						totalTokens: execution.result.usage.totalTokens,
						cost: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							total: execution.result.usage.cost,
						},
					},
				};
			} finally {
				unsubLiveUpdate();
				signal?.removeEventListener("abort", onAbort);
			}
		},
	});
}
