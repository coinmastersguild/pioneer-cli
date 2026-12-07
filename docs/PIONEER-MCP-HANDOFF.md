# Pioneer MCP tools: how Claude uses them

This handoff is for a Claude Code session in any project. Pioneer's tools let Claude hand reading, judging and bulk editing to Pioneer's own models on Beast. The cost goes to Pioneer credits instead of Claude tokens, and file contents never enter Claude's context.

## Setup (already done on this machine)

Two MCP servers are registered for the user, so every project has them:

| Server | What | Runs |
|---|---|---|
| `pioneer-local` | All six tools below; reads local files | `pioneer mcp serve` (stdio), from `~/pioneer-wt/cli-default-model/pi-test.sh mcp serve` |
| `pioneer-alpha` | `pioneer_inference` and `pioneer_analytic` only, with no file access | `https://alpha.pioneers.dev/mcp` (OAuth) |

To check them, run `claude mcp list | grep pioneer`. Both should show ✔.

- **Key:** taken from the stored `pioneer` sign-in (`~/.pi/agent/auth.json`). If a tool returns HTTP 401, run `pioneer`, then `/login`.
- **Server code changed?** Run `/mcp` and reconnect `pioneer-local`. Claude Code only reads tool lists when a server connects.
- **Project root:** the server's root is the directory Claude Code started in. Paths are relative to it.

## The tools, cheapest first

| Tool | Use it for | Cost |
|---|---|---|
| `pioneer_analytic` | Typed decisions with no text output: `choice`, `score`, `noul` (probability of yes). Works on `state` text or file `paths`. Up to 32 questions per call. | 1 credit per 10k input tokens |
| `pioneer_find` | "Which files matter for X?" before opening anything. Keyword prefilter, then Analytics scores the top 12. | ~1 credit |
| `pioneer_read` | A question about specific files. The answer cites `path:line`. | 1 credit |
| `pioneer_inference` | Summaries, drafts, explanations, first-pass reviews, optionally over `paths`. | 1 credit |
| `pioneer_dispatch` / `pioneer_job` | Many independent coding or scanning tasks in parallel, each in its own git worktree. | 1 credit per model request |

Pioneer's models (currently Qwen 35B-A3B) are weaker than Claude. Use them for volume and first passes. Verify anything you act on, and keep design, security and cross-file reasoning for yourself.

## pioneer_dispatch: parallel workers

Each task runs a headless `pioneer -p` coding agent on Pioneer's `default` model. Each gets its own detached worktree of `HEAD`. When a task finishes, its changes are saved as a patch and the worktree is deleted.

```
pioneer_dispatch {
  tasks: [{ prompt, paths? }, ...],   // 1-64
  instructions?,                      // shared text prepended to every task
  check?,                             // shell command run in each worktree after the worker
  parallel?,                          // 1-16, default 8
  thinking?,                          // off (default) | low | medium | high
  repo?                               // another git repo (absolute, or relative to the project)
}
→ "Started job <id>"

pioneer_job { job, wait_seconds? }    // up to 600
→ one line per task: done/failed · check pass/fail · diffstat · patch path
```

Apply a patch in the repo: `git apply --3way <patch>`. Patches are written to `$TMPDIR/pioneer-jobs/<id>/w<n>.patch`.

### How to split work

- **One task per file or module, with exact instructions.** Workers don't see your conversation; the task prompt and `instructions` are all they get.
- **Keep the call small.** Tell workers how to find their own inputs ("run `tsc` and grep for your file", "list files with `git ls-files <dir>`") instead of pasting data into 50 prompts.
- **Use `paths` to say what a task owns.** The check receives them as `$PIONEER_TASK_PATHS` (space-separated), so one command checks each task. Example: `! npx tsc --noEmit 2>&1 | grep -q "^$PIONEER_TASK_PATHS("`.
- **Report-style jobs (scans, audits):** set `paths` to a report file such as `reports/chunk03.md`, tell the worker to write only that file, and the report comes back as the patch.
- **Thinking:** leave it `off` for mechanical edits. With reasoning on, 16 parallel workers took 20–630 s each on one-line fixes. Use `low` or `medium` when tasks need judgment.

### Gotchas (learned the hard way)

1. **Workers start from `HEAD`.** Uncommitted changes are not in their worktrees, so commit or stash first, or point `repo` at a clean checkout. Patches are made against that commit.
2. **Ignored files are missing in worktrees.** Real `node_modules` directories up to 3 levels deep are symlinked in, but generated or gitignored files (model catalogs, `.env`, build output) are not. Copy them in through `instructions` or at the start of `check`.
3. **Test the `check` command in the repo before dispatching.** A broken check marks every task failed. Patches are still saved either way, so a bad check costs labels, not work.
4. **Claude Code moves MCP calls longer than 120 s to the background.** You'll get a notification when `pioneer_job` returns. Keep working meanwhile.
5. **Job state lives in the server process.** Reconnecting or restarting `pioneer-local` loses the status table, though patches stay on disk.
6. **Capacity:** Beast serves about 650–800 tok/s across 16–32 parallel streams. `parallel: 16` is the useful ceiling, and more tasks just queue.
7. **Analytics limits:** 64 KiB request body, 16k-token context, 32 questions per call.

## Recipes

**Dead-code scan.** Chunk source directories into about 25 files per task, with one report file per chunk. Instructions: list the scope's files; for each file and exported symbol, `git grep -n -w <symbol> -- ':!<file>'`; entry points (package.json bin/main/scripts, Makefile, Cargo/mod.rs, Dockerfile) are not dead; write a table `| kind | location | symbol | evidence | confidence |`. Then merge the reports and verify the high-confidence rows yourself before deleting anything.

**Mechanical fix across many files** (renamed API, lint or type errors). One task per file, with `check` set to "no errors left in `$PIONEER_TASK_PATHS`". Apply only patches whose check passed, then run the full check once and fix the leftovers yourself.

**Tests for untested modules.** One task per module: "write tests for `<module>`; `<test command for that file>` must pass", with a `check` that runs that test. Review the tests before keeping them.

**Orientation in a new repo.** `pioneer_find "<what you're looking for>"`, then `pioneer_read` on the top hits with your question. Open files yourself only when you need exact text to edit.

## Paste into a new Claude window

> You have the `pioneer-local` MCP tools (`pioneer_find`, `pioneer_read`, `pioneer_analytic`, `pioneer_inference`, `pioneer_dispatch`, `pioneer_job`). Read `~/pioneer-wt/cli-default-model/docs/PIONEER-MCP-HANDOFF.md` first. Use them to save Claude tokens: Pioneer reads and judges files, and parallel Pioneer workers do bulk edits in worktrees. Plan, verify and review yourself. Task: <your task>
