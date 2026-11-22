// session.mjs — `uika session check [<repo>] [--stop]` (ADR-0028 §2)
// Checks the session discipline a pushed repo is expected to keep: a handle claimed,
// a handoff block present in WORKSTACK.md, and a LEARNINGS entry at wrap. Usable as a
// Stop hook by any harness: --stop prints the host's hook JSON and blocks at most once.
// Documented ephemeral state: to block only once per session, --stop writes a one-byte sentinel
// `uika_stop_<session>` inside an existing `.git/` directory, or in the OS temp directory when the
// target has no `.git/` directory. It never creates `.git/` and writes nothing else.
import { readFileSync, existsSync, writeFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, relative, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { resolveProject } from "./find.mjs";
import { HANDLE } from "./lint.mjs";
import { resolveLearningsPath, lintLearnings } from "./encore.mjs";

const HANDOFF_KEYS = ["From→To", "Done", "Next", "Files", "Verify", "Blockers"];
const MIGRATED = /<!--\s*uika:migrated\s*-->/;
const HANDLE_IN_BLOCK = /^From→To:\s*(\S+)\s*→\s*(\S+)/;
const INCIDENT_SIGNAL = /\b(oom|exit\s*137|timeout|600s|ci\s+fail(?:ure)?|audit\s+fail(?:ure)?|workaround|crash|failed|failure)\b/i;
const NO_NEW_SIM = /\bno new sim incident\b/i;

// Pure analysis of a WORKSTACK body — the unit tests drive this directly.
export function analyzeWorkstack(text) {
  const lines = text.split(/\r?\n/);
  let migrated = false;
  const badHandles = [];
  let blocks = 0;
  const handoffs = [];
  const nonMigratedBlocks = [];
  let seen;
  let current = null;

  for (const raw of lines) {
    const line = raw.replace(/^\s*(?:-\s+)?/, "");
    if (MIGRATED.test(line)) {
      migrated = true;
      current = null;
    }
    const h = line.match(HANDLE_IN_BLOCK);
    if (/^From→To:/.test(line)) {
      blocks++;
      seen = new Set();
      handoffs.push(seen);
      if (!h) badHandles.push("(malformed From→To)");
      else if (!migrated) for (const x of h.slice(1)) if (!HANDLE.test(x)) badHandles.push(x);
      if (!migrated) {
        current = { lines: [line], fields: {} };
        nonMigratedBlocks.push(current);
      }
    }
    const key = HANDOFF_KEYS.find((k) => new RegExp(`^${k}:\\s*\\S`).test(line));
    if (seen && key) {
      seen.add(key);
      if (current && !migrated) {
        if (!/^From→To:/.test(line)) current.lines.push(line);
        current.fields[key] = line.slice(key.length + 1).trim();
      }
    } else if (!/^From→To:/.test(line)) {
      seen = undefined; // Blank lines, headings, fences and prose end this six-line block.
      current = null;
    }
  }

  const latest = nonMigratedBlocks[0] ?? null;
  const blockersVal = latest?.fields.Blockers ?? "";
  const hasActiveBlocker = Boolean(blockersVal && !/^none\b/i.test(blockersVal));
  const signalText = latest ? [latest.fields.Done ?? "", latest.fields.Verify ?? "", blockersVal].join("\n") : "";
  const hasIncidentSignal = Boolean(latest && INCIDENT_SIGNAL.test(signalText));
  const noNewSimExplicit = Boolean(latest && NO_NEW_SIM.test(latest.lines.join("\n")));

  return {
    blocks,
    badHandles,
    completeBlock: blocks > 0 && handoffs.every((keys) => keys.size === HANDOFF_KEYS.length),
    hasHandle: /[a-z]+\.[a-z]+/i.test(text),
    migrated,
    hasActiveBlocker,
    hasIncidentSignal,
    noNewSimExplicit,
  };
}

function read(path) {
  try {
    return readFileSync(path, "utf8").replace(/^﻿/, "");
  } catch {
    return "";
  }
}

function readHookPayload() {
  try {
    if (process.stdin.isTTY || process.stdin.destroyed) return {};
    const data = readFileSync(0, "utf8");
    return JSON.parse(data) || {};
  } catch {
    return {};
  }
}

function gitDirtyPaths(root, relPaths) {
  try {
    const out = execFileSync(
      "git",
      ["-C", root, "status", "--porcelain", "--", ...relPaths],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    return out
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => line.slice(3).trim().replace(/^"(.*)"$/, "$1").replace(/^.* -> /, ""));
  } catch {
    return null;
  }
}

export function runChecks(root) {
  const ws = read(join(root, "WORKSTACK.md"));
  const a = analyzeWorkstack(ws);
  const findings = [];
  if (!a.blocks) findings.push("no handoff block in WORKSTACK.md — write a 6-line From→To block (skills/handoff-protocol)");
  if (a.badHandles.length) findings.push(`handle(s) not <harness>.<role>: ${a.badHandles.join(", ")}`);
  if (a.blocks && !a.completeBlock) findings.push("a handoff block is missing keys — From→To/Done/Next/Files/Verify/Blockers");

  const learningsPath = resolveLearningsPath(root);
  let simEntries = 0;
  if (learningsPath) {
    const raw = read(learningsPath);
    const body = raw.replace(/^#.*$/gm, "").trim();
    if (!body) findings.push("LEARNINGS.md exists but has no entry for this wrap");
    const { entries, errors } = lintLearnings(raw);
    simEntries = entries.length;
    for (const err of errors) findings.push(`LEARNINGS.md SIM lint: ${err}`);
  }

  if ((a.hasActiveBlocker || a.hasIncidentSignal) && !a.noNewSimExplicit) {
    if (!learningsPath || simEntries === 0) {
      findings.push("WORKSTACK.md has an active blocker or failure/timeout/OOM signal, but LEARNINGS.md has no Encore SIM entry — append a SIM entry or mark 'no new SIM incident'");
    } else {
      const relLearnings = relative(root, learningsPath).replace(/\\/g, "/");
      const dirty = gitDirtyPaths(root, ["WORKSTACK.md", relLearnings]);
      if (dirty) {
        const wsDirty = dirty.some((p) => p === "WORKSTACK.md" || p.endsWith("/WORKSTACK.md"));
        const learningsDirty = dirty.some((p) => p === relLearnings || p.endsWith(`/${relLearnings}`));
        if (wsDirty && !learningsDirty) {
          findings.push(`WORKSTACK.md is modified with an active blocker or incident signal while ${relLearnings} is unchanged — append an Encore SIM entry or mark 'no new SIM incident'`);
        }
      }
    }
  }

  return { ok: findings.length === 0, findings, analyzed: a };
}

export async function session({ root, rest, opts }) {
  const [sub = "check", repoArg] = rest;
  if (sub !== "check") throw new Error("usage: session check [<repo>] [--stop]");

  let target = root;
  if (repoArg) {
    const hit = resolveProject(root, repoArg);
    if (!hit.length) throw new Error(`unknown project "${repoArg}" (run: uika where)`);
    target = hit[0][1].paths.find(existsSync) ?? hit[0][1].paths[0];
  }

  const { ok, findings } = runChecks(target);

  if (opts.stop) {
    const sid = String(readHookPayload().session_id ?? "nosession");
    const sentinel = stopSentinel(target, sid);
    if (ok) {
      console.log(JSON.stringify({ suppressOutput: true }));
      return;
    }
    if (existsSync(sentinel)) {
      console.log(JSON.stringify({ suppressOutput: true }));
      return;
    }
    try {
      writeFileSync(sentinel, "1", "utf8");
    } catch {
      /* the block is best-effort; never fail the hook on a write error */
    }
    console.log(JSON.stringify({
      decision: "block",
      reason: `Uika session: ${findings.join("; ")}`,
      systemMessage: "Uika: stopping with an unclaimed/unlogged session — protocol reminder sent.",
    }));
    return;
  }

  console.log(`session check: ${target}`);
  if (ok) {
    console.log("ok — handle claimed, handoff block present, learnings in order");
    return;
  }
  for (const f of findings) console.log(`FAIL  ${f}`);
  process.exit(1);
}

export function stopSentinel(target, sid) {
  // Preserve short alphanumeric IDs; hash all others instead of collapsing distinct sessions.
  const keyId = /^[A-Za-z0-9]{1,32}$/.test(sid) ? sid : `sha256-${createHash("sha256").update(String(sid)).digest("hex")}`;
  const gitDir = join(target, ".git");
  let isDir = false;
  try { isDir = statSync(gitDir).isDirectory(); } catch { /* no .git */ }
  if (isDir) return join(gitDir, `uika_stop_${keyId}`);
  const key = createHash("sha256").update(resolve(target)).digest("hex").slice(0, 12);
  return join(tmpdir(), `uika_stop_${key}_${keyId}`);
}
