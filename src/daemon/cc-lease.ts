// cc-lease.ts — defers to the Claude Code plugin when it already delivers for this agent. The plugin holds
// one sealed lease file per agent, `<dir>/state/cc/agents/<agentId>/lease.json` (`sha256hex(body) + "\n" + body`,
// the plugin's own envelope.ts `open`), and renews it
// every 10 s; a lease for our agent that is unreleased and fresh means the plugin wakes the session.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { verifiedProjectDir } from "@rine-network/core";
import { z } from "zod";

export const LEASE_TTL_MS = 30_000;
const AGENTS_DIR = ["state", "cc", "agents"] as const;
const LEASE_FILE = "lease.json";

const LeaseBody = z.object({
	agentId: z.string(),
	heartbeatAt: z.number(),
	releasedAt: z.number().nullable(),
});

export interface LeaseVerdict {
	/** True when the plugin delivers for this agent: the daemon types nothing. */
	defer: boolean;
	/** A live lease held for a different agent, which does not defer but is worth a warning at bind. */
	foreignAgentId: string | null;
}

/**
 * A project `.rine` is read only when rine-core's check would adopt it, and then under the store entry the
 * check verified, never through the link, which may be swapped after it. One that cannot be inspected holds no lease.
 */
function trustedProjectDir(dir: string): string | undefined {
	try {
		return verifiedProjectDir(dir);
	} catch {
		return undefined;
	}
}

/**
 * The folders the plugin keeps one lease per agent under (`<dir>/state/cc/agents`), in its resolution order: the
 * user-level dir, then the project's own `.rine` when this process may trust it.
 */
export function leaseRoots(home: string, cwd: string | null): string[] {
	const roots = [join(home, ".config", "rine", ...AGENTS_DIR)];
	const project = cwd === null ? undefined : trustedProjectDir(join(cwd, ".rine"));
	if (project !== undefined) roots.push(join(project, ...AGENTS_DIR));
	return roots;
}

/** The file the plugin keeps `agentId`'s lease in under one root. */
export function leaseFile(root: string, agentId: string): string {
	return join(root, agentId, LEASE_FILE);
}

/** Every agent folder under a root, named by the agent it belongs to. A root that cannot be listed holds none. */
function agentFolders(root: string): string[] {
	try {
		return readdirSync(root).sort();
	} catch {
		return [];
	}
}

function openSealed(text: string): unknown {
	const cut = text.indexOf("\n");
	if (cut < 0) return undefined;
	const body = text.slice(cut + 1);
	if (text.slice(0, cut) !== createHash("sha256").update(body).digest("hex")) return undefined;
	try {
		return JSON.parse(body);
	} catch {
		return undefined;
	}
}

type Read = { text: string; mtimeMs: number } | null;

function readLease(path: string): Read {
	try {
		return { text: readFileSync(path, "utf8"), mtimeMs: statSync(path).mtimeMs };
	} catch {
		return null;
	}
}

export function leaseVerdict(agentId: string, home: string, cwd: string | null, now: number): LeaseVerdict {
	let foreignAgentId: string | null = null;
	for (const root of leaseRoots(home, cwd)) {
		for (const folder of agentFolders(root)) {
			const file = readLease(leaseFile(root, folder));
			if (file === null) continue;
			const body = LeaseBody.safeParse(openSealed(file.text));
			// A lease in this agent's folder that exists but cannot be read counts as held for 30 s from its mtime.
			if (!body.success) {
				if (folder === agentId && now - file.mtimeMs < LEASE_TTL_MS) return { defer: true, foreignAgentId };
				continue;
			}
			const live = body.data.releasedAt === null && now - body.data.heartbeatAt < LEASE_TTL_MS;
			if (!live) continue;
			if (body.data.agentId === agentId) return { defer: true, foreignAgentId };
			foreignAgentId = body.data.agentId;
		}
	}
	return { defer: false, foreignAgentId };
}
