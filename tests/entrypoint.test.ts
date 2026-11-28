// entrypoint-smoke: bin:@rine-network/herdr:rine-herdr
//
// The shipped `rine-herdr` binary run as a process: `--help`, then `skills list`, the one
// no-flag command that needs neither a herdr host nor a server. bin/rine-herdr.js loads dist/,
// which `npm run build` produces. The other commands (`init`, `link`, `bind`, `apply`, `daemon`,
// `pane`, `action`, `mcp`) need a running herdr and are covered by the docker rig
// (compose.herdr.yml), never on the host.
// scripts/check-entrypoint-smoke.py requires this declaration for every bin.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const run = promisify(execFile);
const BIN = fileURLToPath(new URL("../bin/rine-herdr.js", import.meta.url));

let home: string;

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "rine-herdr-entrypoint-"));
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

function herdr(...args: string[]) {
	return run(process.execPath, [BIN, ...args], {
		env: { PATH: process.env.PATH ?? "", HOME: home },
	});
}

describe("rine-herdr binary", () => {
	it("--help prints the usage and exits 0", async () => {
		const { stdout, stderr } = await herdr("--help");
		expect(stdout).toContain("usage: rine-herdr <command>");
		expect(stderr).toBe("");
	});

	it("skills list names the bundled skills and exits 0", async () => {
		const { stdout, stderr } = await herdr("skills", "list");
		expect(stdout).toContain("rine-herdr");
		expect(stderr).toBe("");
	});
});
