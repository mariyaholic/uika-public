import test from "node:test";
import { spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeWorkstack, runChecks, stopSentinel } from "./session.mjs";

const BLOCK = [
  "From→To: claude.impl → codex.review   model: sonnet",
  "Done: wrote the thing",
  "Next: review it",
  "Files: src/session.mjs",
  "Verify: node --test src",
  "Blockers: none",
].join("\n");

test("analyzeWorkstack accepts a complete handle-shaped block", () => {
  const a = analyzeWorkstack("# WORKSTACK\n\n" + BLOCK + "\n");
  assert.equal(a.blocks, 1);
  assert.equal(a.completeBlock, true);
  assert.deepEqual(a.badHandles, []);
});

test("analyzeWorkstack flags a non-<harness>.<role> handle", () => {
  const a = analyzeWorkstack("From→To: opus-5-48 → claude.tower\nDone: x\n");
  assert.deepEqual(a.badHandles, ["opus-5-48"]);
});

test("analyzeWorkstack grandfathers the migrated section", () => {
  const text = "<!-- uika:migrated -->\nFrom→To: opus-5-48 → claude.tower\nDone: x\n";
  const a = analyzeWorkstack(text);
  assert.equal(a.migrated, true);
  assert.deepEqual(a.badHandles, []);
});

test("analyzeWorkstack reports an incomplete block", () => {
  const a = analyzeWorkstack("From→To: claude.impl → codex.review\nDone: x\n");
  assert.equal(a.blocks, 1);
  assert.equal(a.completeBlock, false);
});

test("runChecks passes a compliant repo", () => {
  const dir = mkdtempSync(join(tmpdir(), "uika-session-"));
  writeFileSync(join(dir, "WORKSTACK.md"), "# WORKSTACK\n\n" + BLOCK + "\n");
  assert.equal(runChecks(dir).ok, true);
});

test("runChecks fails a repo with no handoff block", () => {
  const dir = mkdtempSync(join(tmpdir(), "uika-session-"));
  writeFileSync(join(dir, "WORKSTACK.md"), "# WORKSTACK\n\n## Threads\n- [open] x\n");
  const r = runChecks(dir);
  assert.equal(r.ok, false);
  assert.match(r.findings.join(" "), /no handoff block/);
});

test("handoff completeness is checked per block, including Markdown list indentation", () => {
  const split = "From→To: codex.impl → codex.review\nDone: first\n\nFrom→To: codex.review → codex.impl\nNext: second\nFiles: x\nVerify: x\nBlockers: none\n";
  assert.equal(analyzeWorkstack(split).completeBlock, false);
  assert.equal(analyzeWorkstack(BLOCK + "\n\n" + split).completeBlock, false);
  const indented = BLOCK.split("\n").map((line, i) => `${i ? "  " : "- "}${line}`).join("\n");
  assert.equal(analyzeWorkstack(indented).completeBlock, true);
});

test("stop sentinel identities preserve punctuation and long session suffixes", () => {
  const target = tmpdir();
  assert.notEqual(stopSentinel(target, "a-b"), stopSentinel(target, "ab"));
  assert.notEqual(stopSentinel(target, "x".repeat(40) + "1"), stopSentinel(target, "x".repeat(40) + "2"));
  assert.equal(stopSentinel(target, "a-b"), stopSentinel(target, "a-b"));
});

test("malformed handoffs and unrelated sections cannot complete a session", () => {
  const malformed = analyzeWorkstack(BLOCK + "\nFrom→To: codex.review →\nDone: partial\n");
  assert.equal(malformed.blocks, 2);
  assert.equal(malformed.completeBlock, false);
  assert.deepEqual(malformed.badHandles, ["(malformed From→To)"]);
  const borrowed = "From→To: codex.impl → codex.review\nDone: partial\n\n## Other\nNext: later\nFiles: x\nVerify: y\nBlockers: none\n";
  assert.equal(analyzeWorkstack(borrowed).completeBlock, false);
  assert.equal(analyzeWorkstack(BLOCK.replace("Done: wrote the thing", "Done:")).completeBlock, false);
});

test("Stop hook blocks once per exact session ID and separates punctuation variants", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "uika-stop-lifecycle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".git"));
  const cli = fileURLToPath(new URL("../bin/uika.mjs", import.meta.url));
  const call = (id) => {
    const result = spawnSync(process.execPath, [cli, "session", "check", "--stop", "--root", dir], { input: JSON.stringify({ session_id: id }), encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(call("a-b").decision, "block");
  assert.equal(call("a-b").suppressOutput, true);
  assert.equal(call("ab").decision, "block");
  assert.equal(call("ab").suppressOutput, true);
});

const VALID_SIM = [
  "# LEARNINGS.md",
  "",
  "### Guard OOM in build",
  "- **Area:** cli",
  "- **Problem cluster:** OOM exit 137 under parallel compile",
  "- **Root cause:** unbounded worker memory",
  "- **Rationale:** cap concurrency to 2",
  "- **Predicted vs observed:** predicted 2GB, observed exit 137 at 4 workers",
  "- **Provenance:** feat/sim-test",
  "",
].join("\n");

function makeBlock(overrides = {}) {
  const f = {
    "From→To": "claude.impl → codex.review   model: sonnet",
    Done: "updated parser",
    Next: "review changes",
    Files: "src/session.mjs",
    Verify: "node --test src/session.test.mjs",
    Blockers: "none",
    ...overrides,
  };
  return Object.entries(f).map(([k, v]) => `${k}: ${v}`).join("\n");
}

function gitCommitAll(dir, msg = "init") {
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  execFileSync("git", ["-C", dir, "add", "-A"], { env });
  execFileSync("git", ["-C", dir, "commit", "-qm", msg], { env });
}

test("analyzeWorkstack detects blockers, incident signals, and explicit opt-out on latest non-migrated block", () => {
  const clean = analyzeWorkstack(`# WORKSTACK\n\n${makeBlock({ Blockers: "none; pending merge" })}\n`);
  assert.equal(clean.hasActiveBlocker, false);
  assert.equal(clean.hasIncidentSignal, false);
  assert.equal(clean.noNewSimExplicit, false);

  const blocker = analyzeWorkstack(`# WORKSTACK\n\n${makeBlock({ Blockers: "waiting on CI runner" })}\n`);
  assert.equal(blocker.hasActiveBlocker, true);

  for (const sig of [
    { Done: "fixed OOM during build" },
    { Done: "recovered from exit 137" },
    { Verify: "timeout after 600s fixed" },
    { Done: "resolved CI failure on main" },
    { Blockers: "audit failure on check" },
    { Done: "applied workaround for path quoting" },
    { Done: "fixed crash in parser" },
    { Verify: "previously failed on Windows" },
  ]) {
    const a = analyzeWorkstack(`# WORKSTACK\n\n${makeBlock(sig)}\n`);
    assert.equal(a.hasIncidentSignal, true, `expected signal for ${JSON.stringify(sig)}`);
  }

  const twoBlocks = [
    "# WORKSTACK",
    "",
    makeBlock({ Done: "clean update", Blockers: "none" }),
    "",
    makeBlock({ Done: "older OOM crash", Blockers: "blocked on old thing" }),
    "",
    "<!-- uika:migrated -->",
    makeBlock({ Done: "legacy failure", Blockers: "legacy blocker" }),
  ].join("\n");
  const latestClean = analyzeWorkstack(twoBlocks);
  assert.equal(latestClean.hasActiveBlocker, false);
  assert.equal(latestClean.hasIncidentSignal, false);

  const optOut = analyzeWorkstack(`# WORKSTACK\n\n${makeBlock({ Done: "fixed timeout", Blockers: "none; no new SIM incident" })}\n`);
  assert.equal(optOut.hasIncidentSignal, true);
  assert.equal(optOut.noNewSimExplicit, true);

  const migratedOnly = analyzeWorkstack(`<!-- uika:migrated -->\n${makeBlock({ Done: "old failure", Blockers: "old blocker" })}\n`);
  assert.equal(migratedOnly.hasActiveBlocker, false);
  assert.equal(migratedOnly.hasIncidentSignal, false);
  assert.equal(migratedOnly.noNewSimExplicit, false);
});

test("runChecks enforces SIM lint and Encore SIM wrap-gate across register/, docs/, and root LEARNINGS.md", (t) => {
  const dir1 = mkdtempSync(join(tmpdir(), "uika-session-sim-"));
  t.after(() => rmSync(dir1, { recursive: true, force: true }));

  writeFileSync(join(dir1, "WORKSTACK.md"), `# WORKSTACK\n\n${makeBlock()}\n`);
  writeFileSync(join(dir1, "LEARNINGS.md"), "# LEARNINGS\n\n### Bad entry\n- **Area:** nope\n");
  const invalidSim = runChecks(dir1);
  assert.equal(invalidSim.ok, false);
  assert.match(invalidSim.findings.join("\n"), /SIM lint/);

  writeFileSync(join(dir1, "LEARNINGS.md"), "# LEARNINGS\n\nJust legacy notes\n");
  writeFileSync(join(dir1, "WORKSTACK.md"), `# WORKSTACK\n\n${makeBlock({ Done: "fixed exit 137 OOM" })}\n`);
  const missingSim = runChecks(dir1);
  assert.equal(missingSim.ok, false);
  assert.match(missingSim.findings.join("\n"), /no Encore SIM entry/);

  writeFileSync(join(dir1, "WORKSTACK.md"), `# WORKSTACK\n\n${makeBlock({ Done: "fixed exit 137 OOM", Blockers: "none; no new SIM incident" })}\n`);
  assert.equal(runChecks(dir1).ok, true);

  // docs/LEARNINGS.md is also resolved cleanly
  const dirDocs = mkdtempSync(join(tmpdir(), "uika-session-docs-sim-"));
  t.after(() => rmSync(dirDocs, { recursive: true, force: true }));
  mkdirSync(join(dirDocs, "docs"), { recursive: true });
  writeFileSync(join(dirDocs, "WORKSTACK.md"), `# WORKSTACK\n\n${makeBlock({ Done: "fixed exit 137 OOM" })}\n`);
  writeFileSync(join(dirDocs, "docs", "LEARNINGS.md"), VALID_SIM);
  assert.equal(runChecks(dirDocs).ok, true);

  // Git repo wrap-gate catches dirty WORKSTACK.md with unchanged register/LEARNINGS.md
  const gitDir = mkdtempSync(join(tmpdir(), "uika-session-git-"));
  t.after(() => rmSync(gitDir, { recursive: true, force: true }));
  execFileSync("git", ["-C", gitDir, "init", "-q"]);
  mkdirSync(join(gitDir, "register"), { recursive: true });
  writeFileSync(join(gitDir, "WORKSTACK.md"), `# WORKSTACK\n\n${makeBlock({ Blockers: "waiting on CI" })}\n`);
  writeFileSync(join(gitDir, "register", "LEARNINGS.md"), VALID_SIM);
  gitCommitAll(gitDir, "initial");

  assert.equal(runChecks(gitDir).ok, true);

  writeFileSync(join(gitDir, "WORKSTACK.md"), `# WORKSTACK\n\n${makeBlock({ Done: "fixed 600s timeout", Blockers: "waiting on CI" })}\n`);
  const dirtyWsOnly = runChecks(gitDir);
  assert.equal(dirtyWsOnly.ok, false);
  assert.match(dirtyWsOnly.findings.join("\n"), /register\/LEARNINGS\.md is unchanged/);

  writeFileSync(join(gitDir, "register", "LEARNINGS.md"), VALID_SIM + "\n### Second\n- **Area:** cli\n- **Problem cluster:** p\n- **Root cause:** r\n- **Rationale:** c\n- **Predicted vs observed:** o\n- **Provenance:** s\n");
  assert.equal(runChecks(gitDir).ok, true);
});
