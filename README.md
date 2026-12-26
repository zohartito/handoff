# handoff

Portable session-state CLI for AI coding tools. When you switch mid-task between Claude Code, Cursor, Codex, or Gemini (usually because you hit a rate limit), `handoff` gives the next tool the same context the last tool had: what was tried, what failed, what was decided, what you corrected.

No cloud. No database. No servers. Just a `.handoff/` folder of markdown and JSON files in your project root.

## The problem

You're deep in a task. Claude Code hits its 5-hour limit. You open Cursor. You now spend 10 minutes re-explaining the task, the constraints, what you already tried, what the agent got wrong last time. Half of it you forget to mention. The new tool repeats the same mistakes.

## What handoff does

`handoff init` drops a `.handoff/` folder in your project. Your AI tool reads and writes structured files there as it works (task, progress, decisions, attempts, corrections, environment, references). When you switch tools, the next one reads the same folder and picks up where the last left off.

For Claude Code this is zero-friction (hooks auto-inject on session start, auto-refresh on stop). For Cursor/Codex/Gemini you run `handoff switch <tool>` — it saves state, builds a primer, copies it to your clipboard, and launches the target tool in the current directory. Paste and go.

## Quick start

```bash
cd my-project
handoff init
handoff install --tool claude-code
```

`init` creates state files only. Copy the hook settings printed by `install` into the project's `.claude/settings.json`, and add the [logging instructions](#integration-recipe-claude-code) to `CLAUDE.md`. Both steps are manual; `install` prints instructions without changing configuration.

Run `handoff doctor` to check the hook wiring, then start a new Claude Code session. SessionStart hydrates context and Stop captures selected events; the logging instructions ask the agent to record decisions and corrections as it works.

Hit a rate limit? Switch tools:

```bash
handoff switch cursor
```

State is saved, primer is on your clipboard, Cursor is launching. Paste the primer as your first message.

## Installation

Requires Node 22.22.3+ (the minimum validated runtime, also covered by CI). The Cursor adapter uses built-in `node:sqlite`, which is experimental in Node 22; the launcher suppresses that SQLite warning. No other runtime dependencies beyond `commander`.

```bash
npm install -g @zohartito/handoff
```

These docs describe the 0.9.2 source release. If the published npm build does not yet provide `compact`, `stale`, `--key`, or `--evidence`, install this checkout from source and run `npm run release:check` to verify its built commands:


```bash
git clone https://github.com/zohartito/handoff.git
cd handoff
npm install
npm run build
npm link
```

## Commands

Run `handoff <command> --help` for full options on any command.

### `handoff init [--from <tool>] [--force]`

Scaffolds `.handoff/` in the current directory. `--from <tool>` records the initial source tool in `meta.json`; identity and environment start as templates. Fill in identity manually and run `handoff save` to capture the environment. `--force` overwrites an existing folder.

### `handoff status`

Shows which files in `.handoff/` are filled vs still template. Filled files show `●`, untouched templates show `○`, and the initial correction rule is labelled `seeded` with `◐`. Quick signal for whether the current session has captured anything meaningful yet.

### `handoff save`

Refreshes the environment snapshot in `environment.md` — os, user, node version, cwd, git branch and head. Called automatically by the Claude Code Stop hook; run manually before a cross-tool switch if you skipped the hook.

### `handoff attempt <what> [--error <trace>] [--fix <desc>] [--summary <text>] [--evidence <paths...>]`

Logs a failed approach to `attempts.md`. Use this the moment you know an approach didn't pan out — the next tool needs to know not to retry it.

```bash
handoff attempt "run migration with --force" \
  --error "connection pool exhausted at step 3" \
  --fix "batch in groups of 100" \
  --summary "bulk write hits pg pool limit"
```

### `handoff decide <choice> [--because <reason>] [--alt <alternatives...>] [--key <key>] [--evidence <paths...>]`

Logs a design decision to `decisions.md`. Capture the decision, the reasoning, and the alternatives you rejected so the next session doesn't re-litigate it.

```bash
handoff decide "use zod for request validation" \
  --because "already a dep via trpc, team knows it" \
  --alt "joi" "yup" "hand-rolled"
```

`--key` names the fact the entry asserts (e.g. `--key deploy.target`). Logging a newer entry under the same key **revokes** the older one: it's marked `**superseded:** true` in place (with a `revoked-by` pointer), drops out of primers and retrieval, but keeps its full text in the file for audit. Re-asserting an old value later just makes it active again. This is the fix for stale facts polluting the primer — an append-only log measurably underperforms *no memory at all* once facts drift ([TEPA, arXiv:2608.07429](https://arxiv.org/abs/2608.07429)).

### `handoff correct <action> --user-said <text> [--lesson <text>] [--key <key>] [--evidence <paths...>]`

Logs a user correction to `corrections.md`. When the user pushes back on an approach, log it verbatim — the lesson travels with the project. `--key` works as in `handoff decide`: when a correction updates a fact logged before, the stale entry is revoked instead of competing with the new one.

```bash
handoff correct "was about to add a new ORM layer" \
  --user-said "no new deps, use the raw pg client that's already wired up" \
  --lesson "this project values minimal deps over abstraction"
```

`handoff decide`, `handoff correct` and `handoff attempt` accept `--evidence <paths...>` (also `evidence: string[]` on their MCP tools) to record each file's repo-relative path and the first 16 hex characters of its SHA-256. Paths resolve from the directory containing `.handoff/`; files must exist and remain inside that directory, including symlink targets. `handoff stale` reports OK, CHANGED, MISSING, or UNREADABLE (the file exists but cannot be read, for example after a permissions change) for each active entry's evidence; add `--json` for structured output or `--check` to exit 1 on anything but OK. Primers mark affected entries `(evidence changed: re-check before trusting)`. After reviewing the evidence, re-log a decision or correction with the same `--key` to supersede the old entry and capture fresh hashes. Attempts have no `--key`, so a stale attempt stays flagged until you edit or remove its entry in `attempts.md`.

### `handoff prime [--tool <tool>] [--max-chars <n>]`

Emits a tool-specific primer prompt to stdout. Pipe it, redirect it, or read it. `--tool` accepts `claude-code`, `claude-desktop`, `cursor`, `codex`, `gemini`, or `generic`. `--max-chars` caps the output length for tools with tight context budgets, including compact and subagent mode. Compact defaults to 2000 characters; an explicit larger cap increases that budget. If mandatory content or user constraints cannot fit, the CLI emits no primer and exits with an error; MCP reports the same failure as a tool error.

### `handoff install --tool <claude-code|claude-desktop|cursor>`

Prints the exact integration instructions for the named tool — the `.claude/settings.json` snippet for Claude Code, the Claude Desktop Project setup recipe (filesystem MCP + attached `.handoff/` files), or the `.cursorrules` additions for Cursor. Copy into place manually; `handoff` does not edit your tool configs.

### `handoff hook <session-start|user-prompt-submit|stop|pre-compact|rate-limit>`

Internal. Called by the Claude Code hook system. Do not invoke directly unless you're debugging the hook wiring. `stop` and `pre-compact` read Claude Code's JSON payload on stdin (including `transcript_path`) and **auto-capture** failed build/test attempts and user corrections from the session transcript. Only `stop` also refreshes the environment snapshot; `pre-compact` leaves it unchanged. Measured on real sessions this catches only a few percent of corrections (see [Keeping `.handoff/` current](#keeping-handoff-current)) — it supplements an explicit end-of-session handoff, it does not replace one. Auto-capture is best-effort and can never break a session; it dedupes via a per-session cursor plus content hashes stored in `.handoff/.capture-state.json`, tags entries with `**source:** auto`, and never writes decisions or a transcript. Automatic attempts and corrections redact common credential assignments, authorization values, private-key blocks and URL passwords before persistence. Raw transcript storage requires an explicit `capture` or paste-ingest command; manual logs and explicit raw captures remain verbatim, so review them before committing.

### `handoff ingest --from <claude-code|cursor|codex|gemini|paste> [--session <id>] [--list] [--out <path>] [--project <path>]`

Reads past AI agent sessions and produces a structured markdown summary. Useful when you want to seed `.handoff/` from work you've already done in another tool.

- `--from claude-code` reads Claude Code JSONL transcripts directly.
- `--from cursor` reads Cursor's `state.vscdb` SQLite file (via built-in `node:sqlite`).
- `--from codex` reads Codex rollout JSONL files from `~/.codex/sessions/...`.
- `--from gemini` reads Gemini saved chats / checkpoints from `~/.gemini/tmp/...`.
- `--from paste` reads a transcript you've already copied out of a tool that has no on-disk logs (Claude Desktop, ChatGPT web, etc.). Exactly one of `--file <path>`, `--stdin`, or `--clipboard` must be supplied. The raw paste lands in `.handoff/transcript.md`; the rendered summary goes to `.handoff/ingested-context.md`.
- `--list` enumerates available sessions instead of ingesting.
- `--session <id>` picks a specific session; Claude Code automatic selection uses the most recent session whose recorded cwd matches the project. If none matches, it fails; use an explicit session ID to intentionally import a parent or sibling session.
- `--out <path>` writes the summary to a file; omit for stdout.
- `--project <path>` scopes the search to a specific project root.

### `handoff capture [--from stdin|file] [--file <path>] [--mode full|summary] [--task <file>] [--decisions <file>] [--corrections <file>]`

AI-runnable end-of-session dump. An outgoing agent feeds its own transcript through `capture` right before the session closes, so the next agent sees the full history plus extracted markers.

- Appends the transcript to `.handoff/transcript.md` with a `## Session <ISO-date>` separator (safe to run twice).
- `--mode full` (default) additionally scans the transcript for `DECISION:` / `TODO:` / `CORRECTION:` / `TASK:` marker lines and appends each to the matching `.handoff/*.md` file. The AI structures its own output with markers; `capture` routes them.
- `--mode summary` only writes the transcript, skips extraction.
- `--task` / `--decisions` / `--corrections` override the default targets (useful in tests or for writing to alternate files).

```bash
# AI pipes its own final message through capture
echo "Session summary...
DECISION: switch to NURBS perforation via AddInnerProfile
CORRECTION: user said perforations go on folds too" | handoff capture --from stdin --mode full
```

If the current project already has a `.handoff/` folder and you omit `--out`,
the summary is also persisted to `.handoff/ingested-context.md`. Future
`handoff prime` / `handoff switch` calls automatically surface that imported
context, so the next tool sees the past transcript even before you've manually
folded it into `task.md`, `progress.md`, etc.

### `handoff switch <tool> [--no-save] [--no-launch]`

One-shot handoff. Saves current state, builds a tool-specific primer, copies it to the clipboard, and launches the target tool in the current working directory.

- For `claude-code`, the clipboard step is skipped — the SessionStart hook injects the primer automatically.
- `--no-save` skips the env refresh.
- `--no-launch` copies the primer to the clipboard but does not spawn the tool. Useful if the target tool is already open.

Supported switch targets: `claude-code`, `claude-desktop`, `cursor`, `codex`, `gemini`. For a generic primer, use `handoff prime --tool generic`. For `claude-desktop` the launch step is always skipped (GUI app, no reliable CLI shim) — primer is copied, you open Claude Desktop and paste into the relevant Project yourself.

### `handoff obsidian sync [--vault <path>] [--project <path>]`

Writes the current project's `.handoff/` content into an Obsidian vault so your session state survives as permanent cross-project memory. Produces:

- `Daily/YYYY-MM-DD.md` — appends one `## handoff: <project> — HH:MM` block per run (idempotent within the same minute).
- `Decisions/YYYY-MM-DD_<project>_<project-id>_<entry-id>.md` — one note per decision, updated in place while the last export is unchanged.
- `Rules/<project>__<project-id>_<entry-id>.md` — one note per correction with the same protection.

Keep `.handoff/obsidian-ids.json` with the logs. It stores project and entry IDs and a fingerprint of each exported note. The decision date comes from its entry timestamp. Earlier files named only by slug stay untouched.

A damaged index stops sync. Edited notes stay in place and the command reports conflicts after processing other notes. After upgrading, a legacy note with no recorded fingerprint must match the current export once. A differing legacy note will need the same reconciliation. For a conflict, move the edited note to a separate name, reconcile the edits in the source log, then sync again. For a damaged index, restore it from a known good copy. Multiple projects on the same machine can append to a shared daily file. The lock coordinates local Handoff processes only. Avoid editing notes or syncing from another computer during a run. An outside write can still race the final replacement.

Vault resolution: `--vault` wins over `HANDOFF_OBSIDIAN_VAULT`. No vault configured → error.

### `handoff search <query> [--limit <n>] [--root <path>...] [--case-sensitive]`

Searches six files in discovered `.handoff/` projects: `task.md`, `progress.md`, `decisions.md`, `corrections.md`, `attempts.md`, and `HANDOFF.md`. Other files (including open loops, identity and transcripts) are not searched. Results are ranked and grouped by project. Default roots: `$HOME` plus common code dirs (`~/code`, `~/repos`, `~/dev`, `~/projects`, `~/src`, `~/work`, `~/Documents/GitHub`, `~/SynologyDrive`). Override with `--root` (repeatable) or `HANDOFF_SEARCH_ROOTS` (colon/semicolon separated). Ranking: exact-word > project recency > file order.

### `handoff recall [query] [--session <path|id>] [--limit <n>] [--window <a:b>]`

Searches the raw Claude Code session transcript instead of the summarized `.handoff/` files, for a request made earlier in a long or compacted session that the primer no longer carries. User and assistant text turns are loaded into an in-memory SQLite FTS5 table (`node:sqlite`, nothing written to disk or to `.handoff/`) and ranked with bm25; each hit is printed verbatim with its turn index, a long turn as the 2,000 characters around the match. `--window a:b` prints turns `a` to `b` in full instead. `--session` takes a JSONL path or a session id; the default is the newest session for this project. Labelled secrets and common key formats are redacted (a password written as plain prose is not recognized), and output over 20,000 characters ends between two turns and says how to read on. The MCP tool `handoff_recall` does the same.

### `handoff patterns [--top <n>] [--root <path>...]`

Aggregates correction themes, failure modes, and initial source-tool attribution across discovered `.handoff/` projects. Its separate walker defaults to `$HOME`, `~/Documents`, `~/code`, `~/Projects`, `~/src`, `~/repos`, `~/dev`, and `~/workspace`; use `--root` or `HANDOFF_SEARCH_ROOTS` to choose explicit roots for either command. Tokenizes corrections/attempts (unigrams + bigrams, stopwords filtered), tags each theme with the project languages it appeared in, and counts each project once under its initial `meta.sourceTool`. These are source attribution counts; switches and tool-use events are not counted. Useful for spotting recurring mistakes you keep correcting LLMs about.

### `handoff verify [--check] [--file <path>] [--stdin]`

Checks whether a receiving agent actually picked up the handoff, instead of you finding out by being annoyed.

Run bare, it prints a restatement prompt: the agent restates the task, the constraints, what already failed, and what's still open. Run with `--check` and the agent's answer, it lists which recorded facts the restatement never mentioned.

```bash
handoff verify                              # print the prompt for the agent
handoff verify --check --file answer.md     # score the agent's restatement
```

**Read the misses, not the number.** Scoring is word overlap, not comprehension — verified adversarially. It cannot see that a restatement *contradicts* the source (negation is invisible), keyword-stuffed nonsense can score full marks, and a correct answer written in synonyms can score zero. That's why it never sets a failing exit code: it's a checklist, not a verdict.

### `handoff mcp [--cwd <path>]`

Runs an MCP (Model Context Protocol) server over stdio so any MCP-speaking agent — Codex, Cursor, Claude Desktop, Kimi Code, the ChatGPT app — can read and write handoff state natively, mid-conversation, without the clipboard round-trip. See [Integration recipe: MCP server](#integration-recipe-mcp-server) for the client config block. Project root comes from `--cwd`, else the `HANDOFF_PROJECT_ROOT` env var, else the current directory.
### `handoff evaluate [--strategy <name>] [--compare] [--sweep] [--json] [--k <n>] [--dir <path>]`

Developer tool that makes the relevance-ranking thresholds decidable by measurement instead of reasoning. It is a **deterministic retrieval eval**: over a set of labelled fixture scenarios (`tests/fixtures/eval/`), it asks whether the ranker surfaces the corrections/attempts a human marked relevant to each task, and reports precision, recall, F1, and MRR — no LLM, no API key, offline and reproducible.

```bash
handoff evaluate                 # score the shipped selection strategy, per scenario
handoff evaluate --compare       # shipped, recurrence, relevance and recency, side by side
handoff evaluate --sweep         # sweep PROMOTION_THRESHOLD 2..6 and report F1 for each
handoff evaluate --primer        # do labelled entries survive the real compact/subagent primer text?
handoff evaluate --json          # machine-readable output
```

The default `shipped` strategy combines task relevance with recency backfill. `recurrence` calls `rankEntries`; `recency` is a last-N control. On the current corpus recurrence beats recency on every metric, and the sweep puts the shipped `PROMOTION_THRESHOLD = 3` on the optimal F1 plateau (raising it to 4+ discards genuine three-time themes).

**What it measures — and does not.** This is retrieval quality: did the right entries reach the top of the list. It does **not** measure agent behaviour, comprehension, or outcomes, and it scores strategy-selected entry IDs rather than executing the final budgeted primer. Character-budget shedding and constraint reinjection can change delivered context. The output states this on every run. See `tests/fixtures/eval/README.md` for the label format.

### `handoff compact [attempts|corrections|decisions|all] [--keep <n>] [--dry-run]`

The log files (`attempts.md`, `corrections.md`, `decisions.md`) are append-only, so on a long-lived project they grow without bound: the same failure gets re-logged every time it recurs (a real `.handoff/` in the wild recorded the identical rate-limit failure nine times), and `prime` re-reads all of it into every future session's context — a linear, ever-growing token tax. `compact` gives the log an explicit **append → compact → archive** lifecycle:

```bash
handoff compact               # dedupe + archive all three logs
handoff compact attempts      # just one file
handoff compact --dry-run     # report what would change, write nothing
```

- **dedupe** — byte-identical entries collapse into one, annotated with a `**seen:** N×` provenance line that keeps the first and last timestamps.
- **archive** — once the distinct live set exceeds `--keep` (default 20), the oldest distinct entries are relocated verbatim into a folded `## Archive` section, so the working set a fresh agent reads first stays bounded.
- **validate** — before the file is replaced, `compact` asserts no distinct entry was dropped and every original event is still counted; if that ever fails it aborts and leaves the file untouched.

Compaction **relocates and counts; it never rewrites an entry's prose.** Lossy summarization would risk dropping a load-bearing error trace — exactly what these files exist to preserve — so the archive is verbatim. It is idempotent: running it again is a no-op until new duplicates accumulate.

## Keeping `.handoff/` current

`.handoff/` is only useful if it reflects reality. Relying on an agent to run `attempt`/`decide`/`correct` by hand does not hold up — in this repo's own history, 14 entries were logged across two days and then nothing for three and a half months across 13 commits.

**The mechanism that actually works is asking the outgoing agent to write the handoff before the session ends.** It still has the whole session in context; nothing automated comes close. One message, at the end:

> Before we lose this session: run `handoff init` if needed, then write the handoff — task, progress, open loops, and especially corrections (things I told you that a fresh agent would get wrong). Log decisions and failed attempts through the CLI. Commit it.

Everything below is a **safety net under that**, not a replacement for it.

- **Auto-capture — a weak net, and measured as such.** The `Stop` and `PreCompact` hooks read the session transcript and log failed build/test attempts and user corrections, tagged `**source:** auto`. Audited against 395 real user messages across 15 sessions, the original rules caught **zero**; after widening them it catches a low single-digit number. That is not a bug to be tuned away — most real corrections carry no cue word at all ("But the whole idea is that they didn't turn it on at the beginning" is a correction, and no lexical rule will see it). Treat auto-capture as a bonus when it fires, never as the reason state stays current.
- **Relevance ranking.** Corrections that recur across three or more entries are promoted to a condensed "Standing rules" block above the recent tail, so a rule you've repeated for months isn't pushed out by three fresh one-offs. Themes made up only of auto-captured entries promote at a higher bar of 5, even without a manually logged confirmation.
- **Mid-session re-injection.** SessionStart re-fires after a compaction (`source: "compact"`), so the full primer already returns then. The optional `UserPromptSubmit` hook covers ordinary drift *between* compactions by re-surfacing standing rules only — and stays silent when nothing has recurred, so the common case costs nothing.

And `handoff doctor` flags an artifact that has drifted out of sync: commits landing with no `handoff save`, a `task.md` naming a version behind `package.json`, or logs gone quiet across many commits. All advisory — staleness never changes the exit code.

## File format

A `.handoff/` directory looks like this:

```
.handoff/
  HANDOFF.md          # index / readme for the folder itself
  task.md             # what we're trying to do
  progress.md         # what's done, what's next
  decisions.md        # what we decided and why
  attempts.md         # what we tried that didn't work
  corrections.md      # what the user pushed back on
  identity.md         # who the user is, preferences, style
  environment.md      # os, node, git, cwd — refreshed on save
  codebase-map.md     # key files, entry points, module layout
  open-loops.md       # unresolved questions, TODOs for next session
  references.md       # links, docs, issue numbers
  meta.json           # schema version, source tool, timestamps, project root
  files.json          # placeholder written by init; no command maintains it yet
  transcript.md       # pasted conversation text, appended by `capture` / `ingest --from paste`
```

**Format constraints:**

- Human-readable markdown plus JSON/JSONL. No binary databases.
- Portable — copy the folder, keep the context. Commit it, zip it, rsync it.
- Tool-agnostic. Shared files contain no Claude-specific idioms. Tool-specific framing happens at primer-generation time.

## Integration recipe: Claude Code

Claude Code has the deepest integration — hooks in `.claude/settings.json` (the `PreCompact` block is optional):

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "",
        "hooks": [
          { "type": "command", "command": "handoff hook session-start" }
        ]
      }
    ],
    "Stop": [
      {
        "matcher": "",
        "hooks": [
          { "type": "command", "command": "handoff hook stop" }
        ]
      }
    ],
    "PreCompact": [
      {
        "matcher": "",
        "hooks": [
          { "type": "command", "command": "handoff hook pre-compact" }
        ]
      }
    ],
    "StopFailure": [
      {
        "matcher": "rate_limit",
        "hooks": [
          { "type": "command", "command": "handoff hook rate-limit" }
        ]
      }
    ]
  }
}
```

- `SessionStart` injects the primer automatically — no paste required.
- `Stop` refreshes `environment.md` **and** auto-captures failed build/test attempts + user corrections from the session transcript, a low-yield supplement to writing the handoff explicitly at session end, not a substitute for it. Auto-captured entries are tagged `**source:** auto` and deduped via `.handoff/.capture-state.json`.
- `PreCompact` (optional) runs the same auto-capture before Claude Code compacts the transcript, so nothing is lost to compaction.
- `StopFailure` with the `rate_limit` matcher logs the event and prints a swap-tool nudge.

**Important:** `StopFailure` is reactive. Claude Code does not currently expose a pre-rate-limit API, so `handoff` cannot warn you before you hit the wall — only after. This is tracked in `ROADMAP.md` under Research.

**Also:** add a section to your `CLAUDE.md` instructing the agent to log as it works:

```markdown
## handoff logging

Log meaningful events as you work:
- `handoff attempt <what> --error <trace>` when an approach fails
- `handoff decide <choice> --because <reason>` when you pick an approach
- `handoff correct <action> --user-said <quote>` when the user pushes back

These keep the `.handoff/` folder current so the next tool has full context.
```

## Integration recipe: Cursor

Cursor can use the [MCP server configuration below](#integration-recipe-mcp-server) for native state tools. For a clipboard-based session handoff, run:

```bash
handoff switch cursor
```

This saves state, builds the primer, copies it to your clipboard, and launches Cursor in the current directory. Paste the primer as your first message.

Add a handoff-awareness section to `.cursorrules`:

```
# handoff

This project uses `handoff` for cross-tool session state. A `.handoff/`
folder in the project root contains task, progress, decisions, attempts,
and corrections as markdown.

Read `.handoff/HANDOFF.md` at the start of each session.
Log significant events with `handoff attempt`, `handoff decide`, and
`handoff correct` as you work.
```

Codex and Gemini also support the switch workflow: `handoff switch codex`, `handoff switch gemini`. A Codex MCP configuration is included below.

## Integration recipe: MCP server

`handoff switch` and `handoff ingest` cover tools with on-disk session logs. For tools that store nothing readable (the ChatGPT app) or a format handoff has no ingest adapter for (Kimi Code), the clipboard primer used to be the only path. `handoff mcp` replaces that with a native one: a stdio [Model Context Protocol](https://modelcontextprotocol.io) server (JSON-RPC 2.0, protocol version `2025-06-18`) that any MCP-speaking agent can call mid-conversation. It is hand-rolled — no `@modelcontextprotocol/sdk`, no new dependency; `commander` is still the only runtime dependency.

It exposes seven tools:

| Tool | Kind | Purpose |
| --- | --- | --- |
| `handoff_context` | read | The compact primer: task, open loops, standing corrections, recent failed attempts. |
| `handoff_open_loops` | read | The project's unfinished work. |
| `handoff_status` | read | Which `.handoff/` files are populated vs template, with sizes + snapshot time (staleness signal). |
| `handoff_recall` | read | Verbatim, bm25-ranked turns from the raw session transcript, or a window `a:b` of turns. |
| `handoff_log_correction` | write | Record that the user corrected the agent. |
| `handoff_log_attempt` | write | Record a failed approach so no future session repeats it. |
| `handoff_log_decision` | write | Record a decision and its reasoning. |

The server operates on one project root, taken from `--cwd`, else `HANDOFF_PROJECT_ROOT`, else the process working directory. Point it at the project you're handing off.

Use a reviewed local checkout for MCP. Run `npm ci`, `npm run build`, and `npm run release:check` in that checkout first. Configure an absolute Node executable and the built checkout's launcher below; MCP startup then executes that local copy without resolving a package from npm. Upgrade the checkout and its lockfile deliberately, rebuild, and rerun the release check.

**Claude Desktop** — add to `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`; Windows: `%APPDATA%\Claude\claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "handoff": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/handoff/bin/handoff.mjs", "mcp"],
      "env": { "HANDOFF_PROJECT_ROOT": "/absolute/path/to/your/project" }
    }
  }
}
```

**Codex** — add to `~/.codex/config.toml`:

```toml
[mcp_servers.handoff]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/handoff/bin/handoff.mjs", "mcp"]
env = { HANDOFF_PROJECT_ROOT = "/absolute/path/to/your/project" }
```

**Cursor** — add to `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global):

```json
{
  "mcpServers": {
    "handoff": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/handoff/bin/handoff.mjs", "mcp", "--cwd", "/absolute/path/to/your/project"]
    }
  }
}
```

Keep these paths pointed at the reviewed checkout and a supported Node installation. Restart the MCP client after a deliberate upgrade.

## Keyboard shortcuts and tray integration

Optional launchers live in `scripts/` (AutoHotkey v2 for Windows, AppleScript for macOS, XDG `.desktop` + shell wrapper for Linux) so you can trigger `handoff switch` from a global hotkey without opening a terminal first — see `scripts/README.md` for install and keybinding steps.

## Architecture

- **Local-first, file-based.** No cloud, no DB, no servers. The source of truth is `.handoff/` in your project root.
- **Per-project.** Each repo has its own `.handoff/`. Context does not leak across projects.
- **Integration layers per tool.** Claude Code uses hooks for zero-friction auto-inject. Cursor, Codex, and Gemini can use `handoff switch` (clipboard plus launcher); MCP clients can also use the native state tools.
- **Ingest parsers.** Claude Code transcripts are read directly from JSONL. Cursor state is read from `state.vscdb` via the built-in `node:sqlite` module — no native bindings, no extra dependencies.

## Roadmap

Everything through v7 has shipped (0.7.x): Claude Code auto-inject hooks, Claude Desktop primers, ingest adapters for Claude Code / Cursor / Codex / Gemini / paste, one-command `handoff switch`, agent-initiated handoffs, concurrency-safe writes, Obsidian sync, `search`/`patterns`/`capture`, and a CI matrix across ubuntu/macos/windows. `ROADMAP.md` is the authoritative per-version history (it doubles as the changelog) plus the adoption-gated future list (v8+).

## Known limitations

- Validated live on Windows and macOS (full CLI pass on real hardware; clipboard via `pbcopy` confirmed). Linux is covered by the CI test matrix but launcher/clipboard paths haven't run on a live Linux desktop — file issues if you hit one.
- Proactive rate-limit warning is not possible yet. Claude Code only fires `StopFailure` after the limit is hit. Blocked upstream.
- Node 20 is unsupported. SQLite is imported during CLI startup, so an unsupported runtime can fail before argument handling, even for `--help`; use the minimum Node version listed under Installation.

## Contributing

File a GitHub issue before opening a PR for anything beyond a bug fix. The file format is part of the contract — additions are welcome, breaking changes need discussion first. Keep the core dependency-free (commander is the only exception).

## License

MIT.
