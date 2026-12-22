import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	mkdir,
	readdir,
	readFile,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
	createHttpHooks,
	ensureImageSelector,
	ReadonlyProvider,
	RealFSProvider,
	VM,
} from "@earendil-works/gondolin";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { ArtifactStore } from "../../src/artifacts/store.js";
import { DEFAULT_MEMORY_BYTES } from "../../src/launch-contracts.js";
import { RunJournal } from "../../src/persistence/journal.js";
import { acquireRunLease } from "../../src/persistence/run-lease.js";
import { canonicalSha256 } from "../../src/preflight/canonical.js";
import { compileLaunchPlan } from "../../src/preflight/compile.js";
import { createExactModelResolver } from "../../src/preflight/models.js";
import { runNativeAttempt } from "../../src/runtime/attempt.js";
import {
	createVmCapacityManager,
	VmCapacityExhaustedError,
} from "../../src/sandbox/capacity.js";
import { WarmCheckpointStore } from "../../src/sandbox/checkpoints.js";
import {
	createGondolinAttemptSandbox,
	GONDOLIN_VERSION,
	GUEST_IMAGE_SELECTOR,
	GUEST_ROOTFS_POLICY,
	guestMemorySize,
} from "../../src/sandbox/gondolin.js";
import { createSubagentService } from "../../src/service.js";
import {
	driveNativeSession,
	type NativeSessionDrive,
} from "./session-drive.js";
import {
	createGondolinTools,
	GUEST_CACHE_HOME,
	sanitizeGuestEnvironment,
} from "./tools.js";
import { withWriteBudget } from "./write-budget.js";

type CheckStatus = "passed" | "failed" | "blocked";

type Check = {
	name: string;
	status: CheckStatus;
	durationMs: number;
	details: string;
};

type VmRecord = {
	id: string;
	hostPid: number | null;
	bootMs: number;
	memory: string;
	cpus: number;
};

type QualificationReport = {
	schema: "pi-subagent-gondolin-qualification";
	createdAt: string;
	platform: NodeJS.Platform;
	architecture: string;
	node: string;
	gondolin: string;
	image: { selector: string; buildId: string | undefined };
	qemu: string;
	fixtureRoot: string;
	checks: Check[];
	vms: VmRecord[];
	nativeSessions: NativeSessionDrive[];
	summary: Record<CheckStatus, number>;
};

const execFileAsync = promisify(execFile);
const MEMORY = guestMemorySize(DEFAULT_MEMORY_BYTES);
const CPUS = 1;
const root = path.resolve(
	process.cwd(),
	".pi",
	"qualification",
	`gondolin-${Date.now()}-${randomUUID().slice(0, 8)}`,
);
const evidenceDirectory = path.resolve(
	process.cwd(),
	".pi",
	"qualification-results",
);
const checks: Check[] = [];
const vms: VmRecord[] = [];
const nativeSessions: NativeSessionDrive[] = [];

function text(result: {
	content: Array<{ type: string; text?: string }>;
}): string {
	return result.content
		.filter((part) => part.type === "text")
		.map((part) => part.text ?? "")
		.join("\n");
}

function assert(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

async function check(name: string, operation: () => Promise<string>) {
	const startedAt = performance.now();
	try {
		const details = await operation();
		checks.push({
			name,
			status: "passed",
			durationMs: Math.round(performance.now() - startedAt),
			details,
		});
		process.stdout.write(`PASS ${name}\n`);
	} catch (error) {
		const details = error instanceof Error ? error.message : String(error);
		checks.push({
			name,
			status: "failed",
			durationMs: Math.round(performance.now() - startedAt),
			details,
		});
		process.stdout.write(`FAIL ${name}: ${details}\n`);
	}
}

async function createVm(workspace: string, readOnly = false): Promise<VM> {
	const provider = new RealFSProvider(workspace);
	const { httpHooks } = createHttpHooks({ blockInternalRanges: true });
	const startedAt = performance.now();
	const vm = await VM.create({
		sandbox: { vmm: "qemu", imagePath: GUEST_IMAGE_SELECTOR },
		memory: MEMORY,
		cpus: CPUS,
		rootfs: {
			mode: GUEST_ROOTFS_POLICY.mode,
			size: GUEST_ROOTFS_POLICY.sizeBytes,
		},
		tmpfs: {},
		startTimeoutMs: 60_000,
		allowWebSockets: false,
		maxHttpBodyBytes: 8 * 1024 * 1024,
		maxHttpResponseBodyBytes: 32 * 1024 * 1024,
		httpHooks,
		dns: { mode: "synthetic" },
		sessionLabel: `pi-subagent qualification ${path.basename(workspace)}`,
		vfs: {
			mounts: {
				"/workspace": readOnly ? new ReadonlyProvider(provider) : provider,
			},
		},
	});
	try {
		await vm.start();
	} catch (error) {
		await vm.close();
		throw error;
	}
	vms.push({
		id: vm.id,
		hostPid: vm.getHostPid(),
		bootMs: Math.round(performance.now() - startedAt),
		memory: MEMORY,
		cpus: CPUS,
	});
	return vm;
}

async function closeVm(vm: VM): Promise<void> {
	const pid = vm.getHostPid();
	await vm.close();
	assert(
		vm.getHostPid() === null,
		`VM ${vm.id} retained a host PID after close`,
	);
	if (pid === null) return;
	for (let attempt = 0; attempt < 20; attempt++) {
		try {
			process.kill(pid, 0);
		} catch {
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error(`VM host process ${pid} remained after close`);
}

async function setupFixtures() {
	await mkdir(root, { recursive: true, mode: 0o700 });
	await mkdir(evidenceDirectory, { recursive: true, mode: 0o700 });
	for (const name of [
		"writer",
		"reader",
		"agent-a",
		"agent-b",
		"quota",
		"adapter",
		"runner",
		"service",
		"service-agent-dir",
		"skill-source",
	]) {
		await mkdir(path.join(root, name), { mode: 0o700 });
	}
	await writeFile(path.join(root, "outside-sentinel"), "HOST_SENTINEL\n");
	await symlink(
		path.join(root, "outside-sentinel"),
		path.join(root, "adapter", "outside-link"),
	);
	await writeFile(path.join(root, "writer", "fixture.txt"), "alpha needle\n");
	await writeFile(path.join(root, "writer", ".env"), "VISIBLE_FIXTURE=yes\n");
	await writeFile(path.join(root, "reader", "fixture.txt"), "read only\n");
	await writeFile(
		path.join(root, "skill-source", "SKILL.md"),
		"---\nname: qualification-skill\ndescription: Qualification skill.\n---\n\n# Skill instructions\n",
	);
	const serviceSkill = path.join(
		root,
		"service",
		".pi",
		"skills",
		"qualification-skill",
	);
	await mkdir(serviceSkill, { recursive: true, mode: 0o700 });
	await writeFile(
		path.join(serviceSkill, "SKILL.md"),
		"---\nname: qualification-skill\ndescription: Use for the service qualification.\n---\n\nWhen calling final_answer, include preloadProof with the exact value SKILL_PRELOADED.\n",
	);
}

async function qualifyGuestStorage() {
	const workspace = path.join(root, "reader");
	const vm = await createVm(workspace, true);
	try {
		const layout = await vm.exec(
			`df -k / /tmp ${GUEST_CACHE_HOME.split("/").slice(0, 3).join("/")} | tail -n +2; grep -c ' tmpfs ' /proc/mounts || true; awk '/MemAvailable/ {print $2}' /proc/meminfo`,
		);
		assert(layout.ok, "guest storage probe failed");
		const lines = layout.stdout.trim().split("\n");
		const disks = lines.slice(0, 3).map((line) => line.split(/\s+/));
		assert(
			disks.every((disk) => disk[0] === "/dev/vda"),
			`scratch paths are not on the root disk: ${layout.stdout}`,
		);
		const rootKiB = Number(disks[0]?.[1]);
		assert(
			rootKiB > 3 * 1024 * 1024 &&
				rootKiB <= GUEST_ROOTFS_POLICY.sizeBytes / 1024,
			`root disk is not sized to the policy: ${rootKiB} KiB`,
		);
		const before = Number(lines.at(-1));
		const fill = await vm.exec(
			`mkdir -p ${GUEST_CACHE_HOME} && dd if=/dev/zero of=${GUEST_CACHE_HOME}/fill bs=1M count=256 2>/dev/null && sync && echo 3 > /proc/sys/vm/drop_caches && awk '/MemAvailable/ {print $2}' /proc/meminfo`,
		);
		assert(fill.ok, "cache fill failed");
		const after = Number(fill.stdout.trim());
		assert(
			before - after < 64 * 1024,
			`a 256 MiB cache write held guest memory: ${before} -> ${after} KiB`,
		);
		return `/, /tmp, and /var are on /dev/vda (${Math.round(rootKiB / 1024)} MiB); a 256 MiB write to ${GUEST_CACHE_HOME} left MemAvailable at ${after} of ${before} KiB.`;
	} finally {
		await closeVm(vm);
	}
}

async function qualifyReadOnly() {
	const workspace = path.join(root, "reader");
	const vm = await createVm(workspace, true);
	try {
		const read = await vm.exec("cat /workspace/fixture.txt");
		assert(read.ok && read.stdout.includes("read only"), "read failed");
		const write = await vm.exec("printf changed > /workspace/fixture.txt");
		assert(!write.ok, "read-only write unexpectedly succeeded");
		assert(
			(await readFile(path.join(workspace, "fixture.txt"), "utf8")) ===
				"read only\n",
			"host fixture changed through read-only provider",
		);
	} finally {
		await closeVm(vm);
	}
	return "ReadonlyProvider rejected guest writes and preserved the host file.";
}

async function qualifyToolsAndBoundary() {
	const workspace = path.join(root, "writer");
	const vm = await createVm(workspace);
	let cancellationObserved = false;
	try {
		const tools = await createGondolinTools(vm, workspace);
		const readResult = await tools.read.execute(
			"read",
			{ path: "fixture.txt" },
			undefined,
			undefined,
			undefined as never,
		);
		assert(text(readResult).includes("alpha needle"), "read tool failed");

		await tools.write.execute(
			"write",
			{ path: "written.txt", content: "before\n" },
			undefined,
			undefined,
			undefined as never,
		);
		await tools.edit.execute(
			"edit",
			{
				path: "written.txt",
				edits: [{ oldText: "before", newText: "after" }],
			},
			undefined,
			undefined,
			undefined as never,
		);
		assert(
			(await readFile(path.join(workspace, "written.txt"), "utf8")) ===
				"after\n",
			"write/edit tools did not write through",
		);

		const lsResult = await tools.ls.execute(
			"ls",
			{ path: "." },
			undefined,
			undefined,
			undefined as never,
		);
		assert(text(lsResult).includes("written.txt"), "ls tool failed");
		const findResult = await tools.find.execute(
			"find",
			{ path: ".", pattern: "*.txt" },
			undefined,
			undefined,
			undefined as never,
		);
		assert(text(findResult).includes("fixture.txt"), "find tool failed");
		const grepResult = await tools.grep.execute(
			"grep",
			{ path: ".", pattern: "needle", literal: true },
			undefined,
			undefined,
			undefined as never,
		);
		assert(text(grepResult).includes("fixture.txt:1"), "grep tool failed");
		const bashResult = await tools.bash.execute(
			"bash",
			{ command: "pwd; test -f .env; printf bash-ok" },
			undefined,
			undefined,
			undefined as never,
		);
		assert(
			text(bashResult).includes("/workspace") &&
				text(bashResult).includes("bash-ok"),
			"bash tool failed or .env was hidden",
		);

		const homeProbe = await vm.exec(
			`test ! -e ${JSON.stringify(path.join(homedir(), ".config", "pi"))}`,
		);
		assert(homeProbe.ok, "host Pi configuration path was visible");
		const siblingProbe = await vm.exec(
			"test ! -e /workspace/../outside-sentinel",
		);
		assert(siblingProbe.ok, "workspace parent escaped the mount");

		const publicNetwork = await vm.exec(
			"curl -fsS --max-time 10 https://example.com >/dev/null",
		);
		assert(publicNetwork.ok, `public HTTPS failed: ${publicNetwork.stderr}`);
		for (const target of [
			"http://127.0.0.1:1",
			"http://169.254.169.254/latest/meta-data/",
		]) {
			const denied = await vm.exec(
				`curl -fsS --connect-timeout 2 --max-time 3 ${target} >/dev/null`,
			);
			assert(!denied.ok, `internal destination unexpectedly worked: ${target}`);
		}

		const controller = new AbortController();
		const sleeping = vm.exec("sleep 60", { signal: controller.signal });
		setTimeout(() => controller.abort(), 200);
		try {
			await sleeping;
		} catch {
			cancellationObserved = true;
		}
		assert(cancellationObserved, "aborted exec did not reject");

		const destructive = await vm.exec(
			"rm -rf /workspace/* /workspace/.[!.]* /workspace/..?* 2>/dev/null || true",
		);
		assert(destructive.ok, "destructive fixture command failed unexpectedly");
		assert(
			(await readFile(path.join(root, "outside-sentinel"), "utf8")) ===
				"HOST_SENTINEL\n",
			"destructive command changed the outside sentinel",
		);
		assert(
			(await readdir(workspace)).length === 0,
			"workspace was not deleted",
		);
	} finally {
		await closeVm(vm);
	}
	return "All seven Pi tools used VM operations; public HTTPS worked; internal targets and host paths were unavailable; destructive writes stayed in the fixture.";
}

async function qualifyWriteBudget() {
	const workspace = path.join(root, "quota");
	const limitBytes = 128 * 1024;
	const { provider, budget } = withWriteBudget(
		new RealFSProvider(workspace),
		limitBytes,
	);
	const { httpHooks } = createHttpHooks({ blockInternalRanges: true });
	const startedAt = performance.now();
	const vm = await VM.create({
		sandbox: { vmm: "qemu", imagePath: GUEST_IMAGE_SELECTOR },
		memory: MEMORY,
		cpus: CPUS,
		rootfs: {
			mode: GUEST_ROOTFS_POLICY.mode,
			size: GUEST_ROOTFS_POLICY.sizeBytes,
		},
		tmpfs: {},
		allowWebSockets: false,
		httpHooks,
		dns: { mode: "synthetic" },
		sessionLabel: "pi-subagent qualification quota",
		vfs: { mounts: { "/workspace": provider } },
	});
	try {
		await vm.start();
	} catch (error) {
		await vm.close();
		throw error;
	}
	vms.push({
		id: vm.id,
		hostPid: vm.getHostPid(),
		bootMs: Math.round(performance.now() - startedAt),
		memory: MEMORY,
		cpus: CPUS,
	});
	try {
		const result = await vm.exec(
			"dd if=/dev/zero of=/workspace/large.bin bs=65536 count=16",
		);
		assert(!result.ok, "oversized workspace write unexpectedly succeeded");
		assert(
			budget.reservedBytes <= limitBytes,
			"write budget reserved beyond its limit",
		);
		assert(budget.exhausted, "budget refusal was not recorded");
		assert(
			/quota/i.test(result.stderr),
			`budget refusal was not reported as a quota error: ${result.stderr.trim()}`,
		);
		const file = await stat(path.join(workspace, "large.bin"));
		assert(file.size <= limitBytes, `host file exceeded quota: ${file.size}`);
		const reservedAfterRefusal = budget.reservedBytes;
		const environment = sanitizeGuestEnvironment(undefined);
		const cache = environment.npm_config_cache;
		assert(
			cache !== undefined && !cache.startsWith("/workspace"),
			"guest package cache is inside the workspace",
		);
		const cacheWrite = await vm.exec(
			[
				"/bin/sh",
				"-lc",
				`mkdir -p "$npm_config_cache" && dd if=/dev/zero of="$npm_config_cache/blob.bin" bs=65536 count=16`,
			],
			{ env: environment },
		);
		assert(
			cacheWrite.ok,
			`guest cache write failed: ${cacheWrite.stderr.trim()}`,
		);
		assert(
			budget.reservedBytes === reservedAfterRefusal,
			"package cache write consumed the workspace write budget",
		);
		return `A 1MiB guest write stopped at ${file.size} bytes under a ${limitBytes}-byte cumulative budget and was refused as a quota error; a 1MiB write to ${GUEST_CACHE_HOME} consumed none of it.`;
	} finally {
		await closeVm(vm);
	}
}

async function qualifyConcurrentIsolation() {
	const workspaceA = path.join(root, "agent-a");
	const workspaceB = path.join(root, "agent-b");
	const [vmA, vmB] = await Promise.all([
		createVm(workspaceA),
		createVm(workspaceB),
	]);
	try {
		await Promise.all([
			vmA.exec("printf agent-a > /workspace/marker"),
			vmB.exec("printf agent-b > /workspace/marker"),
		]);
		assert(
			(await readFile(path.join(workspaceA, "marker"), "utf8")) === "agent-a",
			"agent A marker mismatch",
		);
		assert(
			(await readFile(path.join(workspaceB, "marker"), "utf8")) === "agent-b",
			"agent B marker mismatch",
		);
		const [crossA, crossB] = await Promise.all([
			vmA.exec("test ! -e /workspace/agent-b"),
			vmB.exec("test ! -e /workspace/agent-a"),
		]);
		assert(crossA.ok && crossB.ok, "VMs observed cross-workspace state");
	} finally {
		await Promise.all([closeVm(vmA), closeVm(vmB)]);
	}
	return `Two ${MEMORY}/1-vCPU VMs booted concurrently and wrote only their own mounts.`;
}

let guestAssetBuildId = "";

async function warmFixture(name: string): Promise<string> {
	const workspace = path.join(root, name);
	await mkdir(workspace, { recursive: true, mode: 0o700 });
	await execFileAsync("git", ["init", "-q"], { cwd: workspace });
	await writeFile(path.join(workspace, ".gitignore"), "node_modules/\n");
	await writeFile(
		path.join(workspace, "package.json"),
		`${JSON.stringify({ name: "warm-fixture", version: "1.0.0", private: true, dependencies: { typebox: "1.3.14" } })}\n`,
	);
	await execFileAsync(
		"npm",
		[
			"install",
			"--package-lock-only",
			"--ignore-scripts",
			"--no-audit",
			"--no-fund",
		],
		{ cwd: workspace },
	);
	return workspace;
}

async function timedGuest(
	sandbox: Awaited<ReturnType<typeof createGondolinAttemptSandbox>>,
	command: string,
): Promise<{ ok: boolean; ms: number; stdout: string }> {
	const startedAt = performance.now();
	const result = await sandbox.vm.exec(["/bin/sh", "-lc", command], {
		env: sanitizeGuestEnvironment(undefined),
	});
	return {
		ok: result.ok,
		ms: Math.round(performance.now() - startedAt),
		stdout: result.stdout.trim(),
	};
}

async function qualifyWarmCheckpoint(): Promise<string> {
	const workspace = await warmFixture("warm");
	const store = new WarmCheckpointStore({
		root: path.join(root, "checkpoints"),
	});
	const capacity = await createVmCapacityManager({
		root: path.join(root, "warm-capacity"),
		maxSlots: 1,
	});
	const boot = (warm: boolean) =>
		createGondolinAttemptSandbox({
			owner: "qualification-warm",
			workspace,
			readOnly: false,
			memoryBytes: DEFAULT_MEMORY_BYTES,
			workspaceWriteBytes: 64 * 1024 * 1024,
			capacity,
			createDependencyMountpoints: true,
			...(warm ? { warmCheckpoints: { store, guestAssetBuildId } } : {}),
		});
	const install =
		"cd /workspace && npm ci --no-audit --no-fund >/dev/null 2>&1";

	const cold = await boot(false);
	let coldMs: number;
	try {
		assert(
			cold.record.dependencies.bound.includes("node_modules"),
			"node_modules was not bound",
		);
		const layout = await timedGuest(
			cold,
			"mount | grep ' /workspace/node_modules '",
		);
		assert(
			layout.ok &&
				layout.stdout.startsWith("/dev/vda") &&
				layout.stdout.includes("ext4"),
			`node_modules is not on the root disk: ${layout.stdout}`,
		);
		const coldInstall = await timedGuest(cold, install);
		assert(coldInstall.ok, "cold npm ci failed");
		coldMs = coldInstall.ms;
	} finally {
		await cold.close();
	}
	assert(
		(await readdir(path.join(workspace, "node_modules"))).length === 0,
		"bound node_modules contents reached the host",
	);

	const startedAt = performance.now();
	const first = await boot(true);
	const firstBootMs = Math.round(performance.now() - startedAt);
	try {
		assert(
			first.record.boot.mode === "warm" &&
				first.record.boot.warmup === "created",
			`first warm boot was ${JSON.stringify(first.record.boot)}`,
		);
	} finally {
		await first.close();
	}
	const resumedAt = performance.now();
	const second = await boot(true);
	const secondBootMs = Math.round(performance.now() - resumedAt);
	let warmMs: number;
	try {
		assert(
			second.record.boot.warmup === "reused",
			`second warm boot was ${JSON.stringify(second.record.boot)}`,
		);
		const populated = await timedGuest(second, "ls /workspace/node_modules");
		assert(populated.stdout.includes("typebox"), "warm node_modules is empty");
		const warmInstall = await timedGuest(
			second,
			"cd /workspace && npm ci --offline --no-audit --no-fund >/dev/null 2>&1",
		);
		assert(warmInstall.ok, "warm offline npm ci failed");
		warmMs = warmInstall.ms;
	} finally {
		await second.close();
	}
	const sidecar = await store.readSidecar(
		second.record.boot.checkpointKey ?? "",
	);
	return `Cold npm ci on bound node_modules ${coldMs} ms; warm-up boot ${firstBootMs} ms (warm-up ${first.record.boot.warmupMs} ms, checkpoint ${sidecar?.sizeBytes} bytes); reused boot ${secondBootMs} ms found typebox installed; offline npm ci ${warmMs} ms; host node_modules stayed empty.`;
}

async function qualifyProductionAdapter(): Promise<string> {
	const workspace = path.join(root, "adapter");
	const capacity = await createVmCapacityManager({
		root: path.join(root, "adapter-capacity"),
		maxSlots: 1,
	});
	const sandbox = await createGondolinAttemptSandbox({
		owner: "qualification-adapter",
		workspace,
		readOnly: false,
		memoryBytes: DEFAULT_MEMORY_BYTES,
		workspaceWriteBytes: 64 * 1024,
		capacity,
		skillMounts: [
			{
				hostBaseDir: path.join(root, "skill-source"),
				guestBaseDir: "/skills/qualification-skill",
			},
		],
		contextMounts: [
			{
				guestFilePath: "/context/qualification/AGENTS.md",
				content: "CONTEXT_MOUNTED\n",
			},
		],
	});
	const result = await sandbox.vm.exec(
		"printf production-adapter > /workspace/adapter.txt",
	);
	assert(result.ok, "production adapter guest write failed");
	const skillRead = await sandbox.vm.exec(
		"grep -q 'Skill instructions' /skills/qualification-skill/SKILL.md",
	);
	assert(skillRead.ok, "read-only skill mount was not readable");
	const skillWrite = await sandbox.vm.exec(
		"printf changed > /skills/qualification-skill/SKILL.md",
	);
	assert(!skillWrite.ok, "read-only skill mount accepted a write");
	const contextRead = await sandbox.vm.exec(
		"grep -q 'CONTEXT_MOUNTED' /context/qualification/AGENTS.md",
	);
	assert(contextRead.ok, "read-only context mount was not readable");
	const contextWrite = await sandbox.vm.exec(
		"printf changed > /context/qualification/AGENTS.md",
	);
	assert(!contextWrite.ok, "read-only context mount accepted a write");
	const symlinkEscape = await sandbox.vm.exec(
		"test ! -e /workspace/outside-link",
	);
	assert(symlinkEscape.ok, "workspace symlink escaped its VFS provider");
	process.env.PI_SUBAGENT_QUALIFICATION_SECRET = "HOST_ENV_SENTINEL";
	try {
		const environment = await sandbox.tools.bash.execute(
			"qualification-environment",
			{
				command: `printf %s "\${PI_SUBAGENT_QUALIFICATION_SECRET-unset}"`,
			},
			undefined,
			undefined,
			undefined as never,
		);
		assert(
			text(environment) === "unset",
			"host environment variable reached the guest",
		);
	} finally {
		delete process.env.PI_SUBAGENT_QUALIFICATION_SECRET;
	}
	let commandTimedOut = false;
	try {
		await sandbox.tools.bash.execute(
			"qualification-timeout",
			{
				command: "sleep 3; printf late > /workspace/late.txt",
				timeout: 1,
			},
			undefined,
			undefined,
			undefined as never,
		);
	} catch (error) {
		commandTimedOut = String(error).includes("timed out");
	}
	assert(commandTimedOut, "bash tool timeout was not reported");
	assert(sandbox.isClosed(), "bash timeout did not close the attempt VM");
	await new Promise((resolve) => setTimeout(resolve, 3_500));
	const lateWrite = await stat(path.join(workspace, "late.txt")).then(
		() => true,
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return false;
			throw error;
		},
	);
	assert(!lateWrite, "timed-out guest command completed after VM closure");
	await sandbox.cancel();
	assert(sandbox.isClosed(), "production adapter did not close");
	assert(
		(await readFile(path.join(workspace, "adapter.txt"), "utf8")) ===
			"production-adapter",
		"production adapter write did not reach its workspace",
	);
	return `Production adapter routed a workspace write, exposed a read-only skill namespace through VM ${sandbox.record.vmId}, proved close, and released capacity slot ${sandbox.record.capacitySlot}.`;
}

async function qualifyGlobalCapacity(): Promise<string> {
	const manager = await createVmCapacityManager({
		root: path.join(root, "capacity"),
		maxSlots: 1,
	});
	const first = await manager.acquire("qualification-first");
	try {
		await assertRejectsCapacity(() =>
			manager.acquire("qualification-second", { waitMs: 0 }),
		);
	} finally {
		await first.release();
	}
	const replacement = await manager.acquire("qualification-replacement");
	await replacement.release();
	return `A host socket lease enforced one global slot at 127.0.0.1:${manager.basePort} and released it for replacement.`;
}

async function assertRejectsCapacity(
	operation: () => Promise<unknown>,
): Promise<void> {
	try {
		await operation();
	} catch (error) {
		assert(
			error instanceof VmCapacityExhaustedError,
			`unexpected capacity error: ${String(error)}`,
		);
		return;
	}
	throw new Error("capacity acquisition unexpectedly succeeded");
}

async function qualifyForegroundService(): Promise<string> {
	const workspace = path.join(root, "service");
	await writeFile(path.join(workspace, "task.txt"), "SERVICE_OK\n");
	await writeFile(
		path.join(workspace, "AGENTS.md"),
		"When calling final_answer, include contextProof with the exact value CONTEXT_PROJECTED.\n",
	);
	const modelRuntime = await ModelRuntime.create();
	const agentHash = canonicalSha256("qualification-service-agent");
	const limits = {
		cumulativeRuntimeMs: 60_000,
		attemptTimeoutMs: 30_000,
		totalTokens: 100_000,
		cost: 10,
		outputBytes: 4096,
		workspaceWriteBytes: 0,
		retries: 0,
		resumes: 0,
	};
	const agent = {
		name: "qualification-service",
		displayName: "Qualification service",
		source: "<qualification-service-agent>",
		sha256: agentHash,
		defaultModel: {
			provider: "github-copilot",
			id: "gpt-6-luna",
			thinking: "low" as const,
		},
		allowedModels: ["github-copilot/gpt-6-luna:low"],
		tools: ["read"],
		preloadSkills: ["qualification-skill"],
		contextScopes: ["project" as const],
		workspaceModes: ["read-only" as const],
		limitCeiling: limits,
		memoryCeilingBytes: DEFAULT_MEMORY_BYTES,
		prompt:
			"Read task.txt with the read tool, then call final_answer exactly once with an object whose marker is the single-line file content.",
		scope: "builtin" as const,
	};
	const service = await createSubagentService({
		root: path.join(root, "service-state"),
		agentDir: path.join(root, "service-agent-dir"),
		isProjectTrusted: (cwd) => cwd === workspace,
		agents: new Map([[agent.name, agent]]),
		modelRuntime,
		capacity: await createVmCapacityManager({
			root: path.join(root, "service-capacity"),
			maxSlots: 1,
		}),
		sandbox: {
			packageVersion: GONDOLIN_VERSION,
			imageSha256: canonicalSha256("qualification-image"),
			mountPolicySha256: canonicalSha256("qualification-mount"),
			networkPolicySha256: canonicalSha256("qualification-network"),
			capacityPolicySha256: canonicalSha256("qualification-capacity"),
			rootfsPolicySha256: canonicalSha256("qualification-rootfs"),
			guestDiskBytes: 2 * 1024 * 1024 * 1024,
		},
	});
	const client = service.forOwner({ id: "qualification-service-owner" });
	const preflight = await client.preflight({
		operationId: "qualification-service-operation",
		agent: agent.name,
		task: {
			goal: "Read task.txt and submit its exact content",
			context: [],
			instructions: ["Use read", "Submit through final_answer"],
		},
		contextMode: "fresh",
		model: agent.defaultModel,
		tools: ["read"],
		preloadSkills: [],
		contextScopes: [],
		workspace: { mode: "read-only", cwd: workspace },
		outputSchema: {
			type: "object",
			properties: {
				marker: { type: "string", const: "SERVICE_OK" },
				preloadProof: { type: "string", const: "SKILL_PRELOADED" },
				contextProof: { type: "string", const: "CONTEXT_PROJECTED" },
			},
			required: ["marker", "preloadProof", "contextProof"],
			additionalProperties: false,
		},
		limits,
	});
	const receipt = await client.launch(
		preflight.preflightId,
		preflight.identitySha256,
	);
	const duplicate = await client.launch(
		preflight.preflightId,
		preflight.identitySha256,
	);
	assert(
		duplicate.runId === receipt.runId,
		"service launch was not idempotent",
	);
	const result = await client.wait(receipt.runId);
	assert(
		result.result.status === "completed",
		result.error ?? "service failed",
	);
	assert(
		JSON.stringify(result.structuredOutput) ===
			JSON.stringify({
				marker: "SERVICE_OK",
				preloadProof: "SKILL_PRELOADED",
				contextProof: "CONTEXT_PROJECTED",
			}),
		"service structured output mismatch",
	);
	assert(
		result.result.output?.mediaType === "application/json",
		"service structured artifact missing",
	);
	assert(
		(await client.logs(receipt.runId)).events.length >= 4,
		"service logs missing",
	);
	const restartedService = await createSubagentService({
		root: path.join(root, "service-state"),
		agentDir: path.join(root, "service-agent-dir"),
		isProjectTrusted: (cwd) => cwd === workspace,
		agents: new Map([[agent.name, agent]]),
		modelRuntime,
		capacity: await createVmCapacityManager({
			root: path.join(root, "service-capacity"),
			maxSlots: 1,
		}),
		sandbox: {
			packageVersion: GONDOLIN_VERSION,
			imageSha256: canonicalSha256("qualification-image"),
			mountPolicySha256: canonicalSha256("qualification-mount"),
			networkPolicySha256: canonicalSha256("qualification-network"),
			capacityPolicySha256: canonicalSha256("qualification-capacity"),
			rootfsPolicySha256: canonicalSha256("qualification-rootfs"),
			guestDiskBytes: 2 * 1024 * 1024 * 1024,
		},
	});
	const restarted = restartedService.forOwner({
		id: "qualification-service-owner",
	});
	assert(
		(await restarted.status(receipt.runId)).status === "completed",
		"restarted service did not recover terminal status",
	);
	assert(
		(await restarted.findByOperation("qualification-service-operation"))
			?.runId === receipt.runId,
		"restarted service did not recover operation identity",
	);
	return `Foreground service preflighted, launched idempotently, recovered after restart, and observed ${receipt.runId}.`;
}

async function qualifyAttemptRunner(): Promise<string> {
	const workspace = path.join(root, "runner");
	await writeFile(path.join(workspace, "task.txt"), "RUNNER_OK\n");
	const modelRuntime = await ModelRuntime.create();
	const runId = `run_${randomUUID().replaceAll("-", "")}`;
	const attemptId = `attempt_${randomUUID().replaceAll("-", "")}`;
	const agentHash = canonicalSha256("qualification-runner-agent");
	const toolHash = canonicalSha256("builtin-read");
	const agent = {
		name: "qualification-runner",
		displayName: "Qualification runner",
		source: "<qualification-agent>",
		sha256: agentHash,
		defaultModel: {
			provider: "github-copilot",
			id: "gpt-6-luna",
			thinking: "low" as const,
		},
		allowedModels: ["github-copilot/gpt-6-luna:low"],
		tools: ["read"],
		preloadSkills: [],
		contextScopes: [],
		workspaceModes: ["read-only" as const],
		limitCeiling: {
			cumulativeRuntimeMs: 60_000,
			attemptTimeoutMs: 30_000,
			totalTokens: 100_000,
			cost: 10,
			outputBytes: 4096,
			workspaceWriteBytes: 0,
			retries: 0,
			resumes: 0,
		},
		memoryCeilingBytes: DEFAULT_MEMORY_BYTES,
		prompt:
			"Read task.txt with the read tool, then respond with exactly its single-line content and nothing else.",
		scope: "builtin" as const,
	};
	const workspaceIdentity = canonicalSha256(workspace);
	const plan = await compileLaunchPlan({
		ownerId: "qualification-owner",
		runId,
		attemptId,
		request: {
			operationId: "qualification-runner",
			agent: agent.name,
			task: {
				goal: "Read task.txt and return its exact content",
				context: [],
				instructions: ["Use read", "Return only the marker"],
			},
			contextMode: "fresh",
			model: agent.defaultModel,
			tools: ["read"],
			preloadSkills: [],
			contextScopes: [],
			workspace: { mode: "read-only", cwd: workspace },
			limits: agent.limitCeiling,
		},
		agent,
		resources: [
			{
				kind: "agent",
				name: agent.name,
				source: agent.source,
				sha256: agentHash,
			},
			{
				kind: "tool",
				name: "read",
				source: "<builtin:read>",
				sha256: toolHash,
			},
		],
		contextResources: [],
		workspace: {
			mode: "read-only",
			hostPathSha256: workspaceIdentity,
			baselineSha256: workspaceIdentity,
		},
		sandbox: {
			packageVersion: GONDOLIN_VERSION,
			imageSha256: canonicalSha256("qualification-image"),
			mountPolicySha256: canonicalSha256("qualification-mount"),
			networkPolicySha256: canonicalSha256("qualification-network"),
			capacityPolicySha256: canonicalSha256("qualification-capacity"),
			rootfsPolicySha256: canonicalSha256("qualification-rootfs"),
			guestDiskBytes: 2 * 1024 * 1024 * 1024,
		},
		resolveModel: createExactModelResolver(modelRuntime),
	});
	const lease = await acquireRunLease({
		root: path.join(root, "runner-leases"),
		runId,
	});
	const journal = await RunJournal.open(
		path.join(root, "runner-runs"),
		runId,
		lease,
	);
	const artifactStore = await ArtifactStore.open({
		root: path.join(root, "runner-artifacts"),
		maxArtifactBytes: plan.limits.outputBytes,
		maxTotalBytes: plan.limits.outputBytes * 2,
		lease,
	});
	const runnerCapacity = await createVmCapacityManager({
		root: path.join(root, "runner-capacity"),
		maxSlots: 1,
	});
	const result = await runNativeAttempt({
		plan,
		agent,
		workspacePath: workspace,
		modelRuntime,
		capacity: runnerCapacity,
		lease,
		journal,
		artifactStore,
		skills: { catalog: [], preloadPrompt: "" },
		contextFiles: { files: [] },
		sessionRoot: path.join(root, "runner-sessions"),
	});
	await lease.release();
	assert(result.result.status === "completed", result.error ?? "runner failed");
	assert(result.output.trim() === "RUNNER_OK", "runner output mismatch");
	assert(result.result.output !== undefined, "runner output artifact missing");
	assert(
		(await artifactStore.export(result.result.output)).content
			.toString("utf8")
			.trim() === "RUNNER_OK",
		"runner output artifact mismatch",
	);
	assert((await journal.readEvents()).length >= 4, "runner journal incomplete");
	assert(result.sessionFile !== undefined, "runner session was not persisted");
	const resumedAttemptId = `attempt_${randomUUID().replaceAll("-", "")}`;
	const { identitySha256: _identity, ...resumeBase } = plan;
	const resumeDraft = { ...resumeBase, attemptId: resumedAttemptId };
	const resumePlan = {
		...resumeDraft,
		identitySha256: canonicalSha256(resumeDraft),
	};
	const resumeLease = await acquireRunLease({
		root: path.join(root, "runner-leases"),
		runId,
	});
	const resumeJournal = await RunJournal.open(
		path.join(root, "runner-runs"),
		runId,
		resumeLease,
	);
	const resumeArtifacts = await ArtifactStore.open({
		root: path.join(root, "runner-artifacts"),
		maxArtifactBytes: plan.limits.outputBytes,
		maxTotalBytes: plan.limits.outputBytes * 2,
		lease: resumeLease,
	});
	const resumed = await runNativeAttempt({
		plan: resumePlan,
		agent,
		workspacePath: workspace,
		modelRuntime,
		capacity: runnerCapacity,
		lease: resumeLease,
		journal: resumeJournal,
		artifactStore: resumeArtifacts,
		skills: { catalog: [], preloadPrompt: "" },
		contextFiles: { files: [] },
		sessionRoot: path.join(root, "runner-sessions"),
		resumeSessionFile: result.sessionFile,
	});
	await resumeLease.release();
	assert(
		resumed.result.status === "completed",
		resumed.error ?? "resume failed",
	);
	return `Production runner completed ${attemptId}, reopened its persisted session in a fresh VM as ${resumedAttemptId}, and proved both VM cleanups.`;
}

async function qualifyNativeSessions(): Promise<string> {
	const modelRuntime = await ModelRuntime.create();
	const available = await modelRuntime.getAvailable();
	const modelAvailable = available.some(
		(model) => model.provider === "github-copilot" && model.id === "gpt-6-luna",
	);
	assert(modelAvailable, "github-copilot/gpt-6-luna is not authenticated");
	const drives = await Promise.all([
		driveNativeSession({
			label: "native-a",
			workspace: path.join(root, "native-a"),
			marker: "NATIVE_AGENT_A_OK",
			modelRuntime,
		}),
		driveNativeSession({
			label: "native-b",
			workspace: path.join(root, "native-b"),
			marker: "NATIVE_AGENT_B_OK",
			modelRuntime,
		}),
	]);
	nativeSessions.push(...drives);
	return `Two native AgentSessions completed concurrently in separate VMs with ${drives[0]?.model}.`;
}

async function qemuVersion(): Promise<string> {
	const { stdout } = await execFileAsync("qemu-system-aarch64", ["--version"]);
	return stdout.split("\n")[0] ?? stdout.trim();
}

async function main() {
	const image = await ensureImageSelector(GUEST_IMAGE_SELECTOR);
	guestAssetBuildId = image.buildId ?? "";
	await setupFixtures();
	await check("read-only workspace", qualifyReadOnly);
	await check("guest storage on the root disk", qualifyGuestStorage);
	await check("tool routing and host boundary", qualifyToolsAndBoundary);
	await check("workspace write budget", qualifyWriteBudget);
	await check("concurrent VM isolation", qualifyConcurrentIsolation);
	await check("global VM capacity lease", qualifyGlobalCapacity);
	await check("production Gondolin adapter", qualifyProductionAdapter);
	await check("warm checkpoint boot", qualifyWarmCheckpoint);
	const modelChecks: [string, () => Promise<string>][] = [
		["production native attempt runner", qualifyAttemptRunner],
		["foreground SubagentService", qualifyForegroundService],
		["concurrent native AgentSessions", qualifyNativeSessions],
	];
	for (const [name, run] of modelChecks) {
		if (process.argv.includes("--no-model")) {
			checks.push({
				name,
				status: "blocked",
				durationMs: 0,
				details: "Calls a paid model; not run with --no-model.",
			});
		} else await check(name, run);
	}
	const summary = checks.reduce<Record<CheckStatus, number>>(
		(result, item) => {
			result[item.status]++;
			return result;
		},
		{ passed: 0, failed: 0, blocked: 0 },
	);
	const report: QualificationReport = {
		schema: "pi-subagent-gondolin-qualification",
		createdAt: new Date().toISOString(),
		platform: process.platform,
		architecture: process.arch,
		node: process.version,
		gondolin: GONDOLIN_VERSION,
		image: { selector: GUEST_IMAGE_SELECTOR, buildId: image.buildId },
		qemu: await qemuVersion(),
		fixtureRoot: root,
		checks,
		vms,
		nativeSessions,
		summary,
	};
	const reportPath = path.join(
		evidenceDirectory,
		`gondolin-${report.createdAt.replaceAll(":", "-")}.json`,
	);
	await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, {
		mode: 0o600,
	});
	process.stdout.write(`\nReport: ${reportPath}\n`);
	process.stdout.write(`Summary: ${JSON.stringify(summary)}\n`);
	if (summary.failed > 0) process.exitCode = 1;
}

await main();
