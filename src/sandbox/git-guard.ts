import {
	SandboxVfsProvider,
	type VfsHookContext,
	type VirtualProvider,
} from "@earendil-works/gondolin";

/** Linux `EPERM`; the guest reads filesystem RPC errno numbers as Linux values. */
const EPERM = 1;

export class GitMetadataWriteError extends Error {
	readonly code = "EPERM";
	readonly errno = EPERM;

	constructor(path: string) {
		super(`workspace Git metadata is read-only in the sandbox: ${path}`);
		this.name = "GitMetadataWriteError";
	}
}

/**
 * Code points HFS+ ignores when it compares names. Git refuses `.git` spelled
 * with them for the same reason: the filesystem resolves both to one entry.
 */
const HFS_IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu;

/** Whether any component of `path` names Git metadata on the host filesystem. */
export function namesGitMetadata(path: string): boolean {
	return path
		.split("/")
		.some(
			(segment) => segment.replace(HFS_IGNORED, "").toLowerCase() === ".git",
		);
}

const READ_OPERATIONS: ReadonlySet<string> = new Set([
	"lstat",
	"read",
	"readFile",
	"readdir",
	"release",
	"stat",
	"statfs",
]);

function opensForReading(flags: string | number | undefined): boolean {
	return flags === undefined || flags === "r" || flags === "rs" || flags === 0;
}

function refuseGitMetadata(context: VfsHookContext): void {
	if (READ_OPERATIONS.has(context.op)) return;
	if (context.op === "open" && opensForReading(context.flags)) return;
	for (const path of [context.path, context.oldPath, context.newPath]) {
		if (path !== undefined && namesGitMetadata(path)) {
			throw new GitMetadataWriteError(path);
		}
	}
}

/**
 * Refuses every guest change to a path named `.git`, at any depth.
 *
 * The host runs Git over this tree once the guest is gone, and Git takes
 * commands to execute (filters, monitors) from the configuration a `.git`
 * entry leads to. That holds for the worktree's own pointer and equally for a
 * repository nested below it, which Git enters to report its state.
 */
class GitMetadataGuard extends SandboxVfsProvider {
	constructor(provider: VirtualProvider) {
		super(provider, { before: refuseGitMetadata });
	}

	// Gondolin runs no hook for `symlink`, and a link is as good as a directory.
	override symlink(target: string, path: string, type?: string) {
		if (namesGitMetadata(path)) {
			return Promise.reject(new GitMetadataWriteError(path));
		}
		return super.symlink(target, path, type);
	}

	override symlinkSync(target: string, path: string, type?: string) {
		if (namesGitMetadata(path)) throw new GitMetadataWriteError(path);
		return super.symlinkSync(target, path, type);
	}
}

export function withGitMetadataGuard(
	provider: VirtualProvider,
): VirtualProvider {
	return new GitMetadataGuard(provider) as unknown as VirtualProvider;
}
