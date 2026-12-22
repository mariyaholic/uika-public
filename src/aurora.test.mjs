// aurora.test.mjs — tests for Aurora auto-sync helper
import test from "node:test";
import assert from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { aurora, propagateRepo, discoverGithubRepos } from "./aurora.mjs";
import { lawBlock, claudeBlock, FINGERPRINT, LAW_BEGIN, LAW_END, CLAUDE_BEGIN, CLAUDE_END } from "./adopt.mjs";

test("aurora sync detects missing targets, skill drift, and home parity safely", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "uika-aurora-"));
  const fakeHome = join(tmp, "fakehome");
  mkdirSync(join(tmp, "skills/sample-skill"), { recursive: true });
  writeFileSync(join(tmp, "skills/sample-skill/SKILL.md"), "---\nname: sample-skill\ndescription: \"test\"\n---\n# Sample\n");
  mkdirSync(join(fakeHome, ".agents/skills"), { recursive: true });

  writeFileSync(
    join(tmp, "estate.json"),
    JSON.stringify({
      estate: {
        skills: { homes: ["~/.agents/skills"] },
        distribution: {
          targets: [{ repo: "fake-repo", path: join(tmp, "nonexistent") }],
        },
      },
    })
  );

  const origHome = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    const res = await aurora({ root: tmp, rest: ["sync"], opts: { homeDir: fakeHome } });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.drift, true);
    // 1 target missing + 1 skill missing in ~/.agents/skills + 3 home faces absent (home, dsh, hermes)
    assert.ok(res.driftCount >= 4);
  } finally {
    process.env.HOME = origHome;
  }
});

test("aurora propagate plans and applies Setlist workstack split and Encore SIM header", async () => {
  const { existsSync, readFileSync } = await import("node:fs");
  const tmp = mkdtempSync(join(tmpdir(), "uika-propagate-"));
  const target = join(tmp, "sibling-repo");
  mkdirSync(target, { recursive: true });

  const longLines = Array.from({ length: 130 }, (_, i) => `- item ${i + 1}`);
  longLines.unshift("From→To: codex.impl → gemini.review\nDate: 2026-11-18\nDone: test\n");
  writeFileSync(join(target, "WORKSTACK.md"), longLines.join("\n"), "utf8");
  writeFileSync(join(target, "LEARNINGS.md"), "# Old Learnings\n- Prior entry\n", "utf8");

  // Dry-run plans without mutating
  const plan = await aurora({ root: tmp, rest: ["propagate"], opts: { target, apply: false } });
  assert.strictEqual(plan.ok, true);
  assert.strictEqual(plan.applied, false);
  assert.strictEqual(plan.changes.length, 2);
  assert.strictEqual(existsSync(join(target, "WORKSTACK-FULL.md")), false);

  // Apply mutates cleanly and is idempotent on second run
  const applied = await aurora({ root: tmp, rest: ["propagate"], opts: { target, apply: true } });
  assert.strictEqual(applied.ok, true);
  assert.strictEqual(applied.applied, true);
  assert.strictEqual(existsSync(join(target, "WORKSTACK-FULL.md")), true);

  const newWorkstack = readFileSync(join(target, "WORKSTACK.md"), "utf8");
  assert.ok(newWorkstack.includes("Setlist"));
  assert.ok(newWorkstack.includes("From→To: codex.impl → gemini.review"));

  const newLearnings = readFileSync(join(target, "LEARNINGS.md"), "utf8");
  assert.ok(newLearnings.includes("<!-- encore:sim -->"));
  assert.ok(newLearnings.includes("- Prior entry"));

  const second = await aurora({ root: tmp, rest: ["propagate"], opts: { target, apply: true } });
  assert.strictEqual(second.changes.length, 0);
});

test("propagateGithub clones, propagates, opens PR, and auto-merges via injected runner", async () => {
  const { propagateGithub } = await import("./aurora.mjs");
  const tmp = mkdtempSync(join(tmpdir(), "uika-gh-prop-"));
  const calls = [];

  const execRunner = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "gh" && args[0] === "repo" && args[1] === "clone") {
      const dest = args[3];
      mkdirSync(dest, { recursive: true });
      writeFileSync(join(dest, "LEARNINGS.md"), "# Learnings\n- item\n", "utf8");
      return "";
    }
    if (cmd === "git" && args[2] === "symbolic-ref") return "main\n";
    if (cmd === "git" && args[2] === "status") return " M LEARNINGS.md\n";
    if (cmd === "gh" && args[0] === "pr" && args[1] === "list") return "";
    if (cmd === "gh" && args[0] === "pr" && args[1] === "create") return "https://github.com/example-owner/demo-repo/pull/99\n";
    return "";
  };

  const res = await propagateGithub({
    root: tmp,
    repos: ["demo-repo"],
    owner: "example-owner",
    apply: true,
    autoMerge: true,
    execRunner,
  });

  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.results.length, 1);
  assert.strictEqual(res.results[0].prUrl, "https://github.com/example-owner/demo-repo/pull/99");
  assert.strictEqual(res.results[0].merged, true);
  assert.ok(calls.some((c) => c[0] === "gh" && c[1] === "pr" && c[2] === "create"));
  assert.ok(calls.some((c) => c[0] === "gh" && c[1] === "pr" && c[2] === "merge" && c.includes("--auto")));
});

test("discoverGithubRepos and discoverLocalRepos include private repos and exclude Uika", async () => {
  const { discoverGithubRepos, discoverLocalRepos } = await import("./aurora.mjs");
  const list = discoverGithubRepos({
    owner: "example-owner",
    execRunner: () => JSON.stringify([
      { nameWithOwner: "example-owner/Uika" },
      { nameWithOwner: "example-owner/uika-public" },
      { nameWithOwner: "example-owner/private-vault" },
      { nameWithOwner: "example-owner/sample-repo" },
    ]),
  });
  assert.deepStrictEqual(list, ["example-owner/private-vault", "example-owner/sample-repo"]);

  const tmp = mkdtempSync(join(tmpdir(), "uika-local-disc-"));
  const root = join(tmp, "Uika");
  const localRepo = join(tmp, "sample-project");
  mkdirSync(join(root, "projects"), { recursive: true });
  mkdirSync(join(localRepo, ".git"), { recursive: true });
  writeFileSync(join(root, "estate.json"), JSON.stringify({ estate: { distribution: { targets: [{ path: localRepo }] } } }));
  writeFileSync(join(root, "projects", "registry.json"), JSON.stringify({ projects: { sp: { paths: [localRepo] } } }));

  const localList = discoverLocalRepos(root);
  assert.deepStrictEqual(localList, [localRepo]);
});

test("discoverGithubRepos excludes es-transfer-* snapshots, *-public, and public -dev twins", () => {
  const list = discoverGithubRepos({
    owner: "example-owner",
    execRunner: () => JSON.stringify([
      { nameWithOwner: "example-owner/Uika", name: "Uika", isPrivate: true },
      { nameWithOwner: "example-owner/es-transfer-snap", name: "es-transfer-snap", isPrivate: true },
      { nameWithOwner: "example-owner/widget-public", name: "widget-public", isPrivate: false },
      { nameWithOwner: "example-owner/app", name: "app", isPrivate: false },
      { nameWithOwner: "example-owner/app-dev", name: "app-dev", isPrivate: true },
      { nameWithOwner: "example-owner/standalone", name: "standalone", isPrivate: false },
    ]),
  });
  assert.deepStrictEqual(list, ["example-owner/app-dev", "example-owner/standalone"]);
});

test("propagateRepo upgrades stale uika:law via blockState, skips public repos, collapses CLAUDE checkpoints, and strips _TODO sections", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "uika-aurora-law-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const estateRoot = join(tmp, "estate");
  const privRepo = join(tmp, "priv");
  const pubRepo = join(tmp, "pub");
  mkdirSync(join(estateRoot, "projects"), { recursive: true });
  mkdirSync(privRepo, { recursive: true });
  mkdirSync(pubRepo, { recursive: true });
  writeFileSync(join(estateRoot, "estate.json"), JSON.stringify({
    estate: { posture: { mode: "near-autopilot", selfEditLock: "full" } },
  }));
  writeFileSync(join(estateRoot, "projects", "registry.json"), JSON.stringify({
    projects: {
      priv: { paths: [privRepo], audience: "personal" },
      pub: { paths: [pubRepo], audience: "public" },
    },
  }));

  const currentBlock = lawBlock(estateRoot);
  writeFileSync(join(privRepo, "AGENTS.md"), [
    "# Priv",
    "",
    "## What this repo is",
    "",
    "_TODO: fill this in._",
    "",
    "## Build",
    "",
    "Run `node --test`.",
    "",
    LAW_BEGIN,
    "- stale",
    FINGERPRINT,
    LAW_END,
    "",
  ].join("\n"));
  writeFileSync(join(privRepo, "CLAUDE.md"), [
    "# CLAUDE.md",
    "",
    "@AGENTS.md",
    "",
    "## Checkpoints for long or delegated work",
    "",
    "- Run `scripts/agent/checkpoint`.",
    "",
    "## Custom",
    "",
    "Keep this line.",
    "",
    CLAUDE_BEGIN,
    "@AGENTS.md",
    CLAUDE_END,
    "",
  ].join("\n"));
  writeFileSync(join(pubRepo, "AGENTS.md"), `# Pub\n\n${LAW_BEGIN}\n- old\n${FINGERPRINT}\n${LAW_END}\n`);

  const pubRes = await propagateRepo({ root: estateRoot, targetDir: pubRepo, apply: true });
  assert.strictEqual(pubRes.changes.length, 0);

  const res = await propagateRepo({ root: estateRoot, targetDir: privRepo, apply: true });
  assert.ok(res.changes.some((c) => c.kind === "uika-law-sync"));
  assert.ok(res.changes.some((c) => c.kind === "agents-todo-strip"));
  assert.ok(res.changes.some((c) => c.kind === "claude-adapter-sync"));

  const agents = readFileSync(join(privRepo, "AGENTS.md"), "utf8");
  assert.ok(agents.includes(currentBlock));
  assert.ok(!agents.includes("_TODO:"));
  assert.ok(agents.includes("Run `node --test`."));

  const claude = readFileSync(join(privRepo, "CLAUDE.md"), "utf8");
  assert.ok(!claude.includes("scripts/agent/checkpoint"));
  assert.ok(claude.includes("Keep this line."));
  assert.ok(claude.includes(claudeBlock()));
  assert.strictEqual((claude.match(/@AGENTS\.md/g) || []).length, 1);

  const again = await propagateRepo({ root: estateRoot, targetDir: privRepo, apply: true });
  assert.strictEqual(again.changes.length, 0);

  // Hand-edited versioned block is skipped without force, overwritten with backup when forced
  const edited = agents.replace("Never push", "Never ever push");
  writeFileSync(join(privRepo, "AGENTS.md"), edited);
  const skipped = await propagateRepo({ root: estateRoot, targetDir: privRepo, apply: true, force: false });
  assert.strictEqual(skipped.changes.length, 0);
  const forced = await propagateRepo({ root: estateRoot, targetDir: privRepo, apply: true, force: true });
  assert.ok(forced.changes.some((c) => c.kind === "uika-law-sync"));
  assert.ok(readdirSync(privRepo).some((f) => f.startsWith("AGENTS.md.bak-")));
});
