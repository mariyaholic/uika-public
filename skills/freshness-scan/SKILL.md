---
name: freshness-scan
description: "Conditional session-start ritual: mtime-first scan for recently modified files, git fallback on ambiguity, then WORKSTACK read."
---

# Freshness scan

Run this at session start when resuming open-ended work, inspecting recent edits, or starting multi-file changes. Skip it when the prompt names exact target files or asks a scoped read-only question. It exists because the most recent edits are usually uncommitted: git status misses recency, mtimes do not.

## Step 1: mtime-first (primary)

Run a depth-capped scan in the launch directory (or repo root when inside a repo).

POSIX / Linux / macOS (Bash):

```sh
find . -maxdepth 4 -type f \
  -not -path '*/.git/*' -not -path '*/node_modules/*' -not -path '*/.venv/*' \
  -not -path '*/dist/*' -not -path '*/build/*' -not -path '*/__pycache__/*' \
  -not -path '*/.worktrees/*' \
  -printf '%TY-%Tm-%Td %TH:%TM %p\n' 2>/dev/null | sort -r | head -15
```

(`-printf` requires GNU find. On macOS, use `stat -f '%Sm %N' -t '%Y-%m-%d %H:%M'` via `-exec`, or run `uika find --since 1d` if `uika` is on PATH.)

Windows (PowerShell):

```powershell
Get-ChildItem -Recurse -File -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -notmatch '\\\.git\\|\\node_modules\\|\\\.venv\\|\\dist\\|\\build\\|\\__pycache__\\|\\\.worktrees\\' } |
  Sort-Object LastWriteTime -Descending |
  Select-Object -First 15 @{n='qtime';e={$_.LastWriteTime.ToString('MM-dd HH:mm')}}, @{n='file';e={$_.FullName.Substring((Get-Location).Path.Length+1)}} |
  Format-Table -AutoSize
```

Read the top 10 to 15 rows; if a file or pattern dominates, treat it as the active thread surface. Ask the owner one direct question if the trail is ambiguous before exploring further.

## Step 2: git fallback (only when unsure)

If the mtime list does not explain the task or tracking state is unclear:

1. `git status --short`
2. Current branch vs main divergence: `git log --oneline -5` and `git branch -a`
3. Stashes/worktrees if stack-adjacent: `git worktree list`

## Step 3: WORKSTACK read

Read `WORKSTACK.md` in the repo root if present (and `LEARNINGS.md` before heavy builds or tool runs if present). It is the ledger of open threads and decides whether the task belongs to an active thread or starts a new one. Keep it updated at wrap (see `skills/wrap-checklist`).

## Output (optional, in-session)

```
Fresh: 12 files (newest 14:32 <path>)
Git: branch feature/example, 12 dirty
Workstack: 2 open threads, 1 assigned to this session
```

Confirm both scans agree before making broad changes.
