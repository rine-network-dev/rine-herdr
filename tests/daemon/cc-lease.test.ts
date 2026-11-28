import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { recordBoundDir } from "@rine-network/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LEASE_TTL_MS, leaseFile, leaseRoots, leaseVerdict } from "../../src/daemon/cc-lease.js";
import { AGENT_ID, writeStoreIdentity } from "./fixtures.js";

const NOW = 1_000_000_000;
const OTHER = "55555555-5555-4555-8555-555555555555";

describe("cc lease", () => {
	let home: string;
	let cwd: string;
	const realHome = process.env.HOME;
	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "rh-home-"));
		cwd = mkdtempSync(join(tmpdir(), "rh-cwd-"));
		process.env.HOME = home;
	});
	afterEach(() => {
		process.env.HOME = realHome;
		rmSync(home, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	});

	const sealed = (body: object): string => {
		const text = JSON.stringify(body);
		return `${createHash("sha256").update(text).digest("hex")}\n${text}`;
	};
	const write = (path: string, text: string, mtimeMs = NOW): void => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
		utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
	};
	const live = (agentId: string, heartbeatAt = NOW - 1_000) => sealed({ agentId, heartbeatAt, releasedAt: null, nonce: "n" });

	/** A project `.rine` that rine-core would adopt: a link to a private store entry with an identity.json, bound here. */
	const adoptProject = (bound = true): string => {
		const store = join(home, ".config", "rine-ids", "project");
		mkdirSync(store, { recursive: true, mode: 0o700 });
		chmodSync(store, 0o700);
		writeStoreIdentity(realpathSync(store));
		const dir = join(cwd, ".rine");
		symlinkSync(store, dir);
		if (bound) recordBoundDir(dir);
		return dir;
	};

	/** The lease file for `agentId` under each root, in resolution order. */
	const leasePaths = (h: string, c: string | null, agentId = AGENT_ID): string[] => leaseRoots(h, c).map((root) => leaseFile(root, agentId));

	it("leaseRoots_followsThePluginResolutionOrder", () => {
		const entry = realpathSync(adoptProject());
		expect(leaseRoots("/h", cwd)).toEqual(["/h/.config/rine/state/cc/agents", `${entry}/state/cc/agents`]);
		expect(leaseRoots("/h", null)).toEqual(["/h/.config/rine/state/cc/agents"]);
		expect(leaseFile("/h/.config/rine/state/cc/agents", AGENT_ID)).toBe(`/h/.config/rine/state/cc/agents/${AGENT_ID}/lease.json`);
	});

	it("leaseRoots_projectDir_isReadUnderTheVerifiedStoreEntry_soALaterSwapOfTheLinkIsNotFollowed", () => {
		const dir = adoptProject();
		const [, project] = leasePaths(home, cwd) as [string, string];
		const entry = realpathSync(dir);
		expect(project).toBe(join(entry, "state", "cc", "agents", AGENT_ID, "lease.json"));
		const evil = mkdtempSync(join(tmpdir(), "rh-evil-"));
		unlinkSync(dir);
		symlinkSync(evil, dir);
		const planted = join(dir, "state", "cc", "agents", AGENT_ID, "lease.json");
		write(planted, live(AGENT_ID));
		expect(readFileSync(planted, "utf8")).toBe(live(AGENT_ID));
		expect(() => readFileSync(project, "utf8")).toThrow(/ENOENT/);
		write(project, live(OTHER));
		expect(readFileSync(project, "utf8")).toBe(live(OTHER));
		expect(readFileSync(planted, "utf8")).toBe(live(AGENT_ID));
		rmSync(evil, { recursive: true, force: true });
	});

	it("leaseRoots_projectDirThatWasNotBoundHere_isNotRead", () => {
		const dir = adoptProject(false);
		write(join(dir, "state", "cc", "agents", AGENT_ID, "lease.json"), live(AGENT_ID));
		expect(leaseRoots("/h", cwd)).toEqual(["/h/.config/rine/state/cc/agents"]);
		expect(leaseVerdict(AGENT_ID, home, cwd, NOW).defer).toBe(false);
	});

	it("leaseRoots_projectDirWithoutAnIdentityRecord_isNotRead", () => {
		mkdirSync(join(cwd, ".rine"), { mode: 0o700 });
		expect(leaseRoots("/h", cwd)).toEqual(["/h/.config/rine/state/cc/agents"]);
	});

	it("leaseVerdict_noFiles_doesNotDefer", () => {
		expect(leaseVerdict(AGENT_ID, home, cwd, NOW)).toEqual({ defer: false, foreignAgentId: null });
	});

	it("leaseVerdict_liveLeaseForThisAgent_defersFromEitherLocation", () => {
		adoptProject();
		const [user, project] = leasePaths(home, cwd) as [string, string];
		write(project, live(AGENT_ID));
		expect(leaseVerdict(AGENT_ID, home, cwd, NOW).defer).toBe(true);
		rmSync(project);
		write(user, live(AGENT_ID));
		expect(leaseVerdict(AGENT_ID, home, cwd, NOW).defer).toBe(true);
	});

	it("leaseVerdict_liveLeaseForAnotherAgent_doesNotDeferButIsReported", () => {
		write((leasePaths(home, cwd, OTHER) as [string])[0], live(OTHER));
		expect(leaseVerdict(AGENT_ID, home, cwd, NOW)).toEqual({ defer: false, foreignAgentId: OTHER });
	});

	it("leaseVerdict_releasedLease_doesNotDefer", () => {
		write((leasePaths(home, cwd) as [string])[0], sealed({ agentId: AGENT_ID, heartbeatAt: NOW - 1000, releasedAt: NOW - 500 }));
		expect(leaseVerdict(AGENT_ID, home, cwd, NOW).defer).toBe(false);
	});

	it("leaseVerdict_staleHeartbeat_doesNotDefer", () => {
		write((leasePaths(home, cwd) as [string])[0], live(AGENT_ID, NOW - LEASE_TTL_MS));
		expect(leaseVerdict(AGENT_ID, home, cwd, NOW).defer).toBe(false);
	});

	it("leaseVerdict_badSeal_countsAsHeldFor30sFromMtime", () => {
		const path = (leasePaths(home, cwd) as [string])[0];
		write(path, `${"0".repeat(64)}\n{"agentId":"${AGENT_ID}"}`, NOW - 5_000);
		expect(leaseVerdict(AGENT_ID, home, cwd, NOW).defer).toBe(true);
		write(path, "garbage", NOW - LEASE_TTL_MS - 1);
		expect(leaseVerdict(AGENT_ID, home, cwd, NOW).defer).toBe(false);
	});

	it("leaseVerdict_badSealInAnotherAgentsFolder_doesNotDefer", () => {
		write((leasePaths(home, cwd, OTHER) as [string])[0], "garbage", NOW - 5_000);
		expect(leaseVerdict(AGENT_ID, home, cwd, NOW)).toEqual({ defer: false, foreignAgentId: null });
	});

	it("leaseVerdict_leaseAtTheOldSharedPath_isNotRead", () => {
		write(join(home, ".config", "rine", "state", "cc", "lease.json"), live(AGENT_ID));
		expect(leaseVerdict(AGENT_ID, home, cwd, NOW)).toEqual({ defer: false, foreignAgentId: null });
	});

	it("leaseVerdict_nullCwd_readsOnlyTheUserLevelFile", () => {
		adoptProject();
		write((leasePaths(home, cwd) as [string, string])[1], live(AGENT_ID));
		expect(leaseVerdict(AGENT_ID, home, null, NOW).defer).toBe(false);
	});
});
