import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

// Ported from redis-mcp's src/yaw-mcp-floor.test.ts. The subject lives in
// scripts/, which tsconfig does not include, so it is run as a child process,
// the same way src/tests/oam-floor.test.ts runs check-oam-floor.mjs.
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..");
const CHECKER = join(REPO_ROOT, "scripts", "check-yaw-mcp-floor.mjs");

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A synthetic repo carrying only the files the checker reads. */
function fixture(files: { compliance?: string; readme?: string; claudeMd?: string }): string {
  const root = mkdtempSync(join(tmpdir(), "fetch-mcp-yaw-floor-"));
  dirs.push(root);
  const devDependencies = files.compliance === undefined ? {} : { "@yawlabs/mcp-compliance": files.compliance };
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", devDependencies }));
  if (files.readme !== undefined) writeFileSync(join(root, "README.md"), files.readme);
  if (files.claudeMd !== undefined) writeFileSync(join(root, "CLAUDE.md"), files.claudeMd);
  return root;
}

/** Offline on purpose: these cases are about drift, not the registry. */
function runChecker(root: string): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, [CHECKER, "--offline", "--root", root], {
    encoding: "utf8",
    timeout: 60_000,
  });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** A JS source served as a data: URL, loaded into the child with --import. */
const stub = (body: string) => "data:text/javascript," + encodeURIComponent(body);

/** A stubbed `fetch` whose registry document reports `version` pinning `compliance`. */
function registryReply(version: string, compliance: string): string {
  return (
    "globalThis.fetch = async () => ({ ok: true, json: async () => ({" +
    ` version: ${JSON.stringify(version)},` +
    ` dependencies: { "@yawlabs/mcp-compliance": ${JSON.stringify(compliance)} } }) });`
  );
}

/** The fixture the online cases use: no drift, so the run reaches the registry check. */
function cleanFixture(): string {
  return fixture({ compliance: "0.21.5", readme: "Tested with Yaw MCP 1.2.12 or newer.\n" });
}

/**
 * Online on purpose, with the registry response stubbed via --import so no
 * request leaves the machine and the case never depends on npm being up.
 */
function runCheckerWithRegistry(root: string, fetchBody: string): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, ["--import", stub(fetchBody), CHECKER, "--root", root], {
    encoding: "utf8",
    timeout: 60_000,
  });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

const TIMEOUT_MS = 60_000;

describe("the Yaw MCP floor is consistent across this repo", () => {
  it(
    "the real repo agrees with itself",
    () => {
      const r = runChecker(REPO_ROOT);
      expect(r.code, `check-yaw-mcp-floor reported drift in this repo:\n${r.out}`).toBe(0);
      expect(r.out).toMatch(/no drift/);
    },
    TIMEOUT_MS,
  );
});

describe("check-yaw-mcp-floor runs from a linked checkout", () => {
  // Node realpaths the main module's URL but not argv[1], so a raw compare of the
  // two skipped main() through a junction or symlink: no output, exit 0 -- a
  // drifted repo passed in silence.
  it(
    "still runs, and still reports drift, when invoked through a junctioned scripts/ directory",
    () => {
      const linkParent = mkdtempSync(join(tmpdir(), "fetch-mcp-yaw-floor-link-"));
      dirs.push(linkParent);
      const linked = join(linkParent, "scripts");
      // "junction" needs no privilege on Windows and is ignored elsewhere.
      symlinkSync(join(REPO_ROOT, "scripts"), linked, "junction");
      const driftRoot = fixture({ readme: "Tested with Yaw MCP 0.0.1 or newer.\n" });
      let r: ReturnType<typeof spawnSync>;
      try {
        r = spawnSync(process.execPath, [join(linked, "check-yaw-mcp-floor.mjs"), "--offline", "--root", driftRoot], {
          encoding: "utf8",
          timeout: 60_000,
        });
      } finally {
        // Remove the link itself before the recursive cleanup ever sees it.
        unlinkSync(linked);
      }
      const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
      expect(r.status, out).toBe(1);
      expect(out).toMatch(/says 0\.0\.1|DRIFT/);
    },
    TIMEOUT_MS,
  );
});

describe("check-yaw-mcp-floor catches drift", () => {
  it(
    "passes a tree with the pinned range and a current claim",
    () => {
      const root = fixture({ compliance: "0.21.5", readme: "Tested with Yaw MCP 1.2.12 or newer.\n" });
      const r = runChecker(root);
      expect(r.code, r.out).toBe(0);
    },
    TIMEOUT_MS,
  );

  it(
    "flags a @yawlabs/mcp-compliance devDependency on another range",
    () => {
      const root = fixture({ compliance: "^0.19.0" });
      const r = runChecker(root);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toMatch(/DRIFT: package\.json pins @yawlabs\/mcp-compliance \^0\.19\.0/);
    },
    TIMEOUT_MS,
  );

  it(
    "does not require the devDependency at all",
    () => {
      const r = runChecker(fixture({ readme: "Tested with Yaw MCP 1.2.12 or newer.\n" }));
      expect(r.code, r.out).toBe(0);
    },
    TIMEOUT_MS,
  );

  it(
    "flags a README claim naming the previous floor, with file and line",
    () => {
      const root = fixture({ compliance: "0.21.5", readme: "# x\n\nTested with Yaw MCP 1.2.10 or newer.\n" });
      const r = runChecker(root);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toMatch(/README\.md:3 +says 1\.2\.10/);
    },
    TIMEOUT_MS,
  );

  it(
    "flags a stale yaw-mcp claim in CLAUDE.md",
    () => {
      const root = fixture({ claudeMd: "Needs yaw-mcp 1.0.17 or newer.\n" });
      const r = runChecker(root);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toMatch(/CLAUDE\.md:1 +says 1\.0\.17/);
    },
    TIMEOUT_MS,
  );

  it(
    "does NOT flag historical mentions of older releases",
    () => {
      const root = fixture({
        readme:
          "Cutting @yawlabs/mcp 1.0.17 moved the grader.\n" +
          "0.20.2 is the one Yaw MCP 1.1.12 requires.\n" +
          "Yaw MCP keeps the first 100,000 bytes by default.\n" +
          "yaw-mcp set fetch env.FETCH_USER_AGENT\n",
      });
      const r = runChecker(root);
      expect(r.code, r.out).toBe(0);
    },
    TIMEOUT_MS,
  );

  it(
    "flags an unparseable package.json",
    () => {
      const root = fixture({ compliance: "0.21.5", readme: "Tested with Yaw MCP 1.2.12 or newer.\n" });
      writeFileSync(join(root, "package.json"), "{not json");
      const r = runChecker(root);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toMatch(/DRIFT: could not read package\.json/);
    },
    TIMEOUT_MS,
  );

  it(
    "flags a missing package.json",
    () => {
      const root = fixture({ compliance: "0.21.5", readme: "Tested with Yaw MCP 1.2.12 or newer.\n" });
      rmSync(join(root, "package.json"));
      const r = runChecker(root);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toMatch(/DRIFT: could not read package\.json/);
    },
    TIMEOUT_MS,
  );

  it(
    'reads the optional "v" and "or later" spellings of a floor claim',
    () => {
      const old = runChecker(fixture({ compliance: "0.21.5", readme: "Tested with Yaw MCP v0.0.1 or later.\n" }));
      expect(old.code, old.out).toBe(1);
      expect(old.out).toMatch(/says 0\.0\.1/);
      const current = runChecker(fixture({ compliance: "0.21.5", readme: "Tested with Yaw MCP v1.2.12 or newer.\n" }));
      expect(current.code, current.out).toBe(0);
    },
    TIMEOUT_MS,
  );

  it(
    "reports both kinds of drift at once, not just the first",
    () => {
      const root = fixture({ compliance: "^0.19.0", readme: "Tested with Yaw MCP 0.0.1 or newer.\n" });
      const r = runChecker(root);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toMatch(/DRIFT: package\.json pins/);
      expect(r.out).toMatch(/DRIFT: 1 Yaw MCP floor claim/);
    },
    TIMEOUT_MS,
  );
});

describe("check-yaw-mcp-floor staleness check (online, stubbed fetch)", () => {
  // Never fails, even when stale or offline: a stale floor is a prompt to re-test.
  it(
    "warns when a newer @yawlabs/mcp is the latest release",
    () => {
      const r = runCheckerWithRegistry(cleanFixture(), registryReply("99.0.0", "0.21.5"));
      expect(r.code, r.out).toBe(0);
      expect(r.out).toMatch(/WARNING: @yawlabs\/mcp 99\.0\.0 is the latest/);
    },
    TIMEOUT_MS,
  );

  it(
    "warns when the latest release pins a different mcp-compliance range",
    () => {
      const r = runCheckerWithRegistry(cleanFixture(), registryReply("1.2.12", "9.9.9"));
      expect(r.code, r.out).toBe(0);
      expect(r.out).toMatch(/WARNING: @yawlabs\/mcp 1\.2\.12 is the latest \(mcp-compliance 9\.9\.9\)/);
    },
    TIMEOUT_MS,
  );

  it(
    "reports the floor as current when the latest release matches it",
    () => {
      const r = runCheckerWithRegistry(cleanFixture(), registryReply("1.2.12", "0.21.5"));
      expect(r.code, r.out).toBe(0);
      expect(r.out).toMatch(/current: matches the latest @yawlabs\/mcp release/);
    },
    TIMEOUT_MS,
  );

  it(
    "does not fail when the registry is unreachable",
    () => {
      const r = runCheckerWithRegistry(
        cleanFixture(),
        'globalThis.fetch = async () => { throw new Error("simulated network down"); };',
      );
      expect(r.code, r.out).toBe(0);
      expect(r.out).toMatch(/staleness not checked: simulated network down/);
    },
    TIMEOUT_MS,
  );
});
