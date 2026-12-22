import { createHash } from "node:crypto";
import net from "node:net";

/*
 * Exclusive ownership through a listening loopback port, which the operating
 * system releases when the owner dies. There are far fewer ports than things
 * to own, so unrelated owners meet on one port. Every listener therefore names
 * what it owns, and an acquirer walks past ports that belong to others.
 */

/** Prime, and no factor of any span used here, so the walk never repeats. */
const STRIDE = 7_919;
const CANDIDATES = 64;
const BANNER_PREFIX = "pi-subagent-lease/1 ";
const PROBE_TIMEOUT_MS = 2_000;
/** A port can be released between the failed bind and the probe. */
const BIND_ATTEMPTS = 3;

export type PortRange = { readonly base: number; readonly span: number };

export type PortLease = {
	readonly port: number;
	isHeld(): boolean;
	release(): Promise<void>;
};

type Occupant =
	| { readonly kind: "none" }
	| { readonly kind: "lease"; readonly identity: string }
	/** Something accepted the connection and did not say what it owns. */
	| { readonly kind: "unidentified" };

function candidatePorts(seed: string, range: PortRange): number[] {
	const start =
		createHash("sha256").update(seed).digest().readUInt32BE(0) % range.span;
	return Array.from(
		{ length: CANDIDATES },
		(_, index) => range.base + ((start + index * STRIDE) % range.span),
	);
}

function probe(port: number): Promise<Occupant> {
	return new Promise((resolve) => {
		const socket = net.connect({ host: "127.0.0.1", port });
		let connected = false;
		let banner = "";
		const finish = (occupant: Occupant) => {
			socket.destroy();
			resolve(occupant);
		};
		const giveUp = () => finish({ kind: connected ? "unidentified" : "none" });
		socket.once("connect", () => {
			connected = true;
		});
		socket.setTimeout(PROBE_TIMEOUT_MS, giveUp);
		socket.once("error", giveUp);
		socket.once("end", giveUp);
		socket.on("data", (chunk) => {
			banner += chunk.toString("latin1");
			const end = banner.indexOf("\n");
			if (end >= 0 && banner.startsWith(BANNER_PREFIX)) {
				finish({
					kind: "lease",
					identity: banner.slice(BANNER_PREFIX.length, end),
				});
			} else if (end >= 0 || banner.length > BANNER_PREFIX.length + 64) {
				giveUp();
			}
		});
	});
}

async function bind(
	port: number,
	identity: string,
): Promise<net.Server | undefined> {
	const server = net.createServer((socket) => {
		socket.on("error", () => {});
		socket.end(`${BANNER_PREFIX}${identity}\n`);
	});
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
				server.off("error", reject);
				resolve();
			});
		});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EADDRINUSE")
			return undefined;
		throw error;
	}
	server.on("error", () => {});
	server.unref();
	return server;
}

function processExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/**
 * Takes the lease on `subject`, or returns undefined while another process
 * may hold it.
 *
 * An occupant that does not identify itself could be the owner with a blocked
 * event loop. Without `previous` that refuses the lease. A caller whose owner
 * writes down its port, and fences writers by that record, passes the record
 * as `previous`: then only an unidentified occupant of the recorded port, with
 * the recorded process alive, can be the owner, and others are walked past.
 */
export async function acquirePortLease(options: {
	subject: string;
	range: PortRange;
	previous?: { readonly port: number; readonly pid: number } | "none";
}): Promise<PortLease | undefined> {
	const identity = createHash("sha256").update(options.subject).digest("hex");
	const { previous } = options;
	if (previous !== undefined && previous !== "none") {
		const occupant = await probe(previous.port);
		if (occupant.kind === "lease" && occupant.identity === identity)
			return undefined;
		if (occupant.kind === "unidentified" && processExists(previous.pid))
			return undefined;
	}
	for (const port of candidatePorts(options.subject, options.range)) {
		for (let attempt = 0; attempt < BIND_ATTEMPTS; attempt += 1) {
			const server = await bind(port, identity);
			if (server) {
				let released: Promise<void> | undefined;
				return {
					port,
					isHeld: () => server.listening,
					release() {
						released ??= new Promise((resolve, reject) => {
							if (!server.listening) return resolve();
							server.close((error) => (error ? reject(error) : resolve()));
						});
						return released;
					},
				};
			}
			const occupant = await probe(port);
			if (occupant.kind === "none") continue;
			if (occupant.kind === "lease" && occupant.identity === identity)
				return undefined;
			if (occupant.kind === "unidentified" && previous === undefined)
				return undefined;
			break;
		}
	}
	return undefined;
}
