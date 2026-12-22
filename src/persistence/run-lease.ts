import { randomUUID } from "node:crypto";
import {
	chmod,
	mkdir,
	open,
	readFile,
	realpath,
	rename,
	stat,
} from "node:fs/promises";
import path from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import {
	assertContractRevision,
	CONTRACT_REVISION,
	IncompatibleContractRevisionError,
	type RunId,
	RunIdSchema,
} from "../contracts.js";
import { PersistenceCorruptionError } from "./journal.js";
import { acquirePortLease, type PortRange } from "./port-lease.js";

const MAX_RECORD_BYTES = 16 * 1024;

export const RunLeaseRecordSchema = Type.Object(
	{
		schema: Type.Literal("pi-subagent-run-lease"),
		contractRevision: Type.Literal(CONTRACT_REVISION),
		runId: RunIdSchema,
		leaseId: Type.String({ minLength: 1, maxLength: 128 }),
		generation: Type.Integer({ minimum: 1 }),
		pid: Type.Integer({ minimum: 1 }),
		processStartedAt: Type.Number({ minimum: 0 }),
		port: Type.Integer({ minimum: 1024, maximum: 65_535 }),
		acquiredAt: Type.String({ format: "date-time" }),
	},
	{ additionalProperties: false },
);
export type RunLeaseRecord = Static<typeof RunLeaseRecordSchema>;

export type RunLease = {
	record: RunLeaseRecord;
	assertCurrent(): Promise<void>;
	release(): Promise<void>;
};

export class RunLeaseUnavailableError extends Error {
	constructor(readonly runId: RunId) {
		super(`run lease unavailable: ${runId}`);
		this.name = "RunLeaseUnavailableError";
	}
}

export class RunLeaseFencedError extends Error {
	constructor(readonly runId: RunId) {
		super(`run lease fenced: ${runId}`);
		this.name = "RunLeaseFencedError";
	}
}

/** Below the ports pi-workflow's run leases use. */
const RUN_LEASE_PORTS: PortRange = { base: 10_000, span: 10_000 };

async function syncDirectory(directory: string): Promise<void> {
	const handle = await open(directory, "r");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

async function readRecord(
	filePath: string,
): Promise<RunLeaseRecord | undefined> {
	try {
		const metadata = await stat(filePath);
		if (metadata.size > MAX_RECORD_BYTES) {
			throw new PersistenceCorruptionError(
				"run lease record exceeds size limit",
			);
		}
		const value = JSON.parse(await readFile(filePath, "utf8")) as unknown;
		assertContractRevision(value, "run lease record");
		if (!Value.Check(RunLeaseRecordSchema, value)) {
			throw new PersistenceCorruptionError("invalid run lease record schema");
		}
		return value as RunLeaseRecord;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		if (
			error instanceof PersistenceCorruptionError ||
			error instanceof IncompatibleContractRevisionError
		) {
			throw error;
		}
		throw new PersistenceCorruptionError("invalid run lease record JSON");
	}
}

export async function acquireRunLease(options: {
	root: string;
	runId: RunId;
}): Promise<RunLease> {
	if (!Value.Check(RunIdSchema, options.runId))
		throw new Error("invalid run ID");
	await mkdir(options.root, { recursive: true, mode: 0o700 });
	await chmod(options.root, 0o700);
	const root = await realpath(options.root);
	const recordPath = path.join(root, `${options.runId}.lease.json`);
	const lease = await acquirePortLease({
		subject: `${root}\0${options.runId}`,
		range: RUN_LEASE_PORTS,
		previous: (await readRecord(recordPath)) ?? "none",
	});
	if (!lease) throw new RunLeaseUnavailableError(options.runId);
	try {
		// Read again now that no other process can be writing it.
		const existing = await readRecord(recordPath);
		const record: RunLeaseRecord = {
			schema: "pi-subagent-run-lease",
			contractRevision: CONTRACT_REVISION,
			runId: options.runId,
			leaseId: randomUUID(),
			generation: (existing?.generation ?? 0) + 1,
			pid: process.pid,
			processStartedAt: performance.timeOrigin,
			port: lease.port,
			acquiredAt: new Date().toISOString(),
		};
		const temporary = `${recordPath}.${process.pid}.${record.leaseId}.tmp`;
		const handle = await open(temporary, "wx", 0o600);
		try {
			await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8");
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(temporary, recordPath);
		await syncDirectory(root);

		return {
			record,
			async assertCurrent() {
				const current = await readRecord(recordPath);
				if (
					!lease.isHeld() ||
					current?.leaseId !== record.leaseId ||
					current.generation !== record.generation
				) {
					throw new RunLeaseFencedError(options.runId);
				}
			},
			release: () => lease.release(),
		};
	} catch (error) {
		await lease.release();
		throw error;
	}
}
