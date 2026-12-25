# handoff — Claude Code project memory

## What this is
Portable session-state CLI for AI coding tools. When you switch mid-task between Claude Code, Cursor, Codex, or Gemini (usually because you hit a rate limit), `handoff` gives the next tool the same co

## How to verify a change
- Tests: `npm test`
- Lint:  `npm run lint`
- Release: `npm run release:check`; also run `node scripts/release-check.mjs <unpacked-package>` against the local npm tarball before publishing.
- First-run walkthrough: `npm run build && node scripts/first-run-walkthrough.mjs`.
  Runs in a temporary repo and compares the current build with the recorded
  baseline in `docs/first-run-before.json`; see `docs/first-run-walkthrough.md`.
  Exits 1 if the first prime after `init` (which runs `save()`) lacks observed
  cwd/branch/commit/`.handoff/` status facts or has fewer than three fact lines.

## Self-improving loop (close the loop)
After installing declared dependencies with `npm ci`, verify locally before committing:
```bash
npm test
npm run lint
git diff --check
```
Review the diff and commit only after these repository-local checks pass.

## Layout
`.claude/`, `.github/`, `.handoff/`, `.planning/`, `bin/`, `scripts/`, `src/`, `templates/`, `tests/`

## Loops
- **`retrieval-eval` (SCHED, nightly)** — retrieval-quality regression run.
  - Runner: `scripts/retrieval-eval.mjs` — rebuilds `tsc -p tsconfig.test.json` and re-runs
    `tests/retrieval.test.ts` + `tests/evaluate.test.ts` via `node --test`; emits `loop-result/v1`
    JSON; exit code = gate. Reuses the existing suites (does NOT duplicate them).
  - Schedule: `scripts/launchd/com.zohartito.handoff.retrieval-eval.plist` (nightly 03:00).
    NOT loaded — replace the checkout placeholder in the plist, copy it into
    `~/Library/LaunchAgents/`, then load that copy with `launchctl load`.
  - Flywheel: local runs append to `.claude/LEARNINGS.md`; `--ci`/`--dry-run` skip the append.
  - Note: this is the scheduled complement to the session-end self-improving loop
    (the checks above) — it guards ranking/metric drift when no PR is open.

## Primer preservation eval
`handoff evaluate --primer` renders the real SessionStart (`buildPrimer`, `SESSION_START_BUDGET`
shared with hook.ts), compact and subagent primers per `tests/fixtures/eval` scenario (9 × 3 rows)
and classifies each labelled-relevant entry as verbatim / standing (condensed or
constraint line) / truncated / missing, with All-Rec and the gap to `computeHandoverRecord`'s residual.
It also reports conservative full-entry precision/recall (complete text only) and exact constraint retention.

## Transcript recall
`handoff recall` / MCP `handoff_recall` (`src/commands/recall.ts`) searches the raw session JSONL
(`parseSessionEvents().turns`) through an in-memory, query-only FTS5 table; it never writes `.handoff/`.
Output passes `redactSecrets`. Coverage, including the compact-primer baseline: `tests/recall.test.ts`.

## Log lifecycle (append → compact → archive)
The log files (`attempts.md`, `corrections.md`, `decisions.md`) are append-only, so they
grow without bound (same failure re-logged on every recurrence). `handoff compact`
(`src/commands/compact.ts`) is the lifecycle: dedupe byte-identical entries into one with a
`**seen:** N×` provenance line, relocate the oldest distinct entries beyond `--keep` into a
verbatim `## Archive` fold, and validate (no distinct entry dropped, every event still counted)
before replacing the file. It RELOCATES and COUNTS — never rewrites prose (determinism
boundary: no lossy summarization of load-bearing traces). Idempotent.

## Conventions
- Follow CONVENTIONS.md (if present) and the global ~/.claude/CLAUDE.md.
- Make surgical, single-purpose changes; match existing style.

## Obsidian sync identities
`obsidian sync` maintains `.handoff/obsidian-ids.json` for independent note identities.
Keep it with the logs; content edits and later sync dates retain the same note.

## Managed hooks
Install, doctor and removal share `src/commands/managed-hooks.ts`, including optional hooks.

## State file safety
All `.handoff/` reads and writes use the guarded helpers in `src/util/fs.ts`.
Reject state symlinks (including parent directories); replacements are atomic.

## Evidence freshness
`decide`, `correct` and `attempt` accept `--evidence <paths...>` (MCP: `evidence: string[]`).
`src/commands/evidence.ts` hashes repo-contained files and checks recorded hashes;
`handoff stale --check` exits 1 for changed, missing or unreadable evidence on active entries;
an unreadable file flags its entry and never aborts a primer.
Primers annotate stale evidence at render time without changing stored entries.
Regression coverage lives in `tests/evidence.test.ts`.
`wiki distill` writes `_Source: corrections.md#<id>_` per entry; the full primer flags wiki
entries whose source correction is superseded or gone (`annotateWikiSources`, `tests/wiki.test.ts`).

## Handover freshness
`handoverFreshness` (`src/commands/prime.ts`) counts commits since task/progress/open-loops last changed.
When even the freshest is `STALE_COMMIT_THRESHOLD` (`src/util/git.ts`, shared with doctor) or more behind,
the full primer/SessionStart hook adds one info-only note; compact/subagent primers carry it only if it fits.
Coverage: `tests/prime.test.ts` ("freshness:").

## Keyed revocation (HOF-06)
`splitEntries` keeps fenced Markdown headings and dividers inside their owning entry,
so filtering a revoked fact removes its entire body. Preserve this boundary in primers;
parser and CLI/hook/switch regressions live in `tests/ranking.test.ts` and `tests/revocation.test.ts`.

## Lessons
Corrections, gotchas, and "don't do X again" notes accumulate in `.claude/lessons.md`
and are consolidated by the `dream` skill. Read them before non-trivial work.

## Agent rules (all harnesses)
- Determinism boundary: anything that must be EXACT (money, geometry, safety limits, scoring, pricing) lives in code; the model only orchestrates and judges.
- Keep this file current: when you change how this repo is run, tested, or structured, update AGENTS.md in the same commit. Keep it under ~150 lines.

## Agent-to-agent (sideways) handoff
The same payload discipline works between two agents running *concurrently*, not just one
session handing off to the next across time. A persists the `.handoff/` payload (`init` ->
author task/progress/open-loops -> `decide` -> `save`); a fresh, concurrent B loads it with
`prime` and finishes. The payload is the ONLY channel — no shared context, no back-channel to
ask A anything, and it's a one-shot point-in-time cut with no locking, so whatever A does not
write down is lost to B. Two carry-over caveats seen in practice: `prime`'s preamble +
rate-limit protocol are framed for a *temporal* resume ("picking up work previously in
progress"), which reads wrong for concurrent agents; and HTML comments in payload files get
dropped by the primer renderer, so never put a load-bearing token inside `<!-- -->`.
Worked example + findings: `multi-agent-lab/experiments/handoff-sideways/` (run_a.sh ->
run_b.sh, NOTES.md).
