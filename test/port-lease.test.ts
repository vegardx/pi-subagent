import { randomUUID } from "node:crypto";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
	acquirePortLease,
	type PortLease,
} from "../src/persistence/port-lease.js";

/** So few ports that every pair of subjects meets. */
const crowded = { base: 47_300, span: 5 };
const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function take(
	options: Partial<Parameters<typeof acquirePortLease>[0]> = {},
): Promise<PortLease | undefined> {
	const lease = await acquirePortLease({
		subject: randomUUID(),
		range: crowded,
		...options,
	});
	if (lease) cleanups.push(() => lease.release());
	return lease;
}

/** A program that is not ours, listening on `port`. */
async function stranger(port: number): Promise<void> {
	const server = net.createServer((socket) => socket.destroy());
	await new Promise<void>((resolve) =>
		server.listen({ host: "127.0.0.1", port }, resolve),
	);
	cleanups.push(() => new Promise((resolve) => server.close(resolve)));
}

async function portOf(subject: string): Promise<number> {
	const lease = await acquirePortLease({ subject, range: crowded });
	if (!lease) throw new Error("the range is not free");
	await lease.release();
	return lease.port;
}

describe("port leases", () => {
	it("lets unrelated owners share a crowded range", async () => {
		const leases = [];
		for (let index = 0; index < crowded.span; index += 1)
			leases.push(await take());
		expect(new Set(leases.map((lease) => lease?.port)).size).toBe(crowded.span);
		expect(await take()).toBeUndefined();
	});

	it("admits one owner of the same subject at a time", async () => {
		const subject = randomUUID();
		const contenders = await Promise.all(
			Array.from({ length: 8 }, () => take({ subject })),
		);
		const winners = contenders.filter((lease) => lease !== undefined);
		expect(winners).toHaveLength(1);
		await winners[0]?.release();
		expect(await take({ subject })).toBeDefined();
	});

	it("walks past another program only when a record fences the owner", async () => {
		const subject = randomUUID();
		await stranger(await portOf(subject));
		expect(await take({ subject })).toBeUndefined();
		expect(await take({ subject, previous: "none" })).toBeDefined();
	});

	it("refuses while the recorded owner may only be slow to answer", async () => {
		const subject = randomUUID();
		const port = await portOf(subject);
		await stranger(port);
		expect(
			await take({ subject, previous: { port, pid: process.pid } }),
		).toBeUndefined();
	});

	it("takes over from a recorded owner whose process is gone", async () => {
		const subject = randomUUID();
		const port = await portOf(subject);
		await stranger(port);
		// Above every platform's largest process id.
		expect(
			await take({ subject, previous: { port, pid: 2 ** 30 } }),
		).toBeDefined();
	});
});
