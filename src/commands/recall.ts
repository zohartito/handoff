import { constants } from "node:buffer";
import { promises as fs } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { exists } from "../util/fs.js";
import { redactSecrets } from "../util/redact.js";
import { findClaudeSessionFile, parseSessionEvents, type SessionTurn } from "./ingest.js";

/**
 * `handoff recall`: verbatim search over the raw session transcript.
 *
 * The primer is a compression of the session; a side request the capture
 * step did not keep is gone from it. Recall defers that compression to query
 * time: every user/assistant text turn goes into an in-memory FTS5 table,
 * ranked by bm25, and a window of turns can be read back verbatim. Nothing is
 * written to disk (no `.handoff/` writes, no DB file) and the table is
 * query-only once loaded. Output is redacted and capped.
 */

export type RecallOpts = {
  /** Session JSONL path, a Claude Code session id/prefix, or "latest". */
  session?: string;
  /** Project used to discover Claude Code sessions. */
  cwd?: string;
  limit?: number;
  /** Inclusive `a:b` turn range to read verbatim. */
  window?: string;
};

export type RecallTurn = SessionTurn & {
  seq: number;
  /** Where the best match starts in `text`. Turns read with a window have none. */
  at?: number;
};
export type RecallResult = { file: string; total: number; turns: RecallTurn[] };

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 50;
const MAX_HIT_CHARS = 2000;
const MAX_OUTPUT_CHARS = 20000;

/** Load turns into an in-memory FTS5 table, then lock it read-only. */
export function buildRecallIndex(turns: SessionTurn[]): DatabaseSync {
  // Older Node 22 builds flag node:sqlite as experimental; drop only that warning (as cursor.ts does).
  const origEmit = process.emitWarning;
  process.emitWarning = (w: any, ...rest: any[]) =>
    /SQLite is an experimental feature/.test(typeof w === "string" ? w : w?.message ?? "")
      ? undefined
      : origEmit.call(process, w, ...rest);
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(":memory:");
  } finally {
    process.emitWarning = origEmit;
  }
  db.exec("CREATE VIRTUAL TABLE turns USING fts5(seq UNINDEXED, role UNINDEXED, ts UNINDEXED, text)");
  const insert = db.prepare("INSERT INTO turns (seq, role, ts, text) VALUES (?, ?, ?, ?)");
  turns.forEach((t, seq) => insert.run(seq, t.role, t.ts ?? "", t.text));
  db.exec("PRAGMA query_only = ON");
  return db;
}

/** Quote each word so user text can never be parsed as FTS5 syntax. */
function toMatchExpr(query: string): string {
  const words = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
  return words.map((w) => `"${w}"`).join(" OR ");
}

export function parseWindow(spec: string): [number, number] {
  const m = /^(\d+):(\d+)$/.exec(spec.trim());
  if (!m) throw new Error(`--window must be a:b (got "${spec}")`);
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (b < a) throw new Error(`--window end ${b} is before start ${a}`);
  return [a, b];
}

async function resolveSession(session: string | undefined, cwd: string): Promise<string> {
  const spec = session ?? "latest";
  if (spec.endsWith(".jsonl")) {
    const file = resolve(cwd, spec);
    if (!(await exists(file))) throw new Error(`session file not found: ${file}`);
    return file;
  }
  // An id is a plain name; with a path separator it could reach another project's sessions.
  const found = /^[\w-]+$/.test(spec) ? await findClaudeSessionFile(resolve(cwd), spec) : null;
  if (!found) throw new Error(`no Claude Code session found for ${resolve(cwd)} (session: ${spec})`);
  return found;
}

/** Ranked hits for `query`, or the verbatim turns in `window`. */
export async function recallTurns(query: string, opts: RecallOpts = {}): Promise<RecallResult> {
  const file = await resolveSession(opts.session, opts.cwd ?? process.cwd());
  // Node can't hold a longer text, and the parser would take such a file for an empty one.
  const { size } = await fs.stat(file);
  if (size > constants.MAX_STRING_LENGTH) {
    throw new Error(`session file is too large to read (${Math.round(size / 1e6)} MB, the limit is ${Math.floor(constants.MAX_STRING_LENGTH / 1e6)} MB): ${file}`);
  }
  const { turns } = await parseSessionEvents(file, 0, Infinity);
  const db = buildRecallIndex(turns);
  try {
    let rows: Array<Record<string, unknown>>;
    if (opts.window) {
      const [a, b] = parseWindow(opts.window);
      rows = db.prepare("SELECT seq, role, ts, text FROM turns WHERE seq BETWEEN ? AND ? ORDER BY seq").all(a, b);
    } else {
      const expr = toMatchExpr(query);
      if (!expr) throw new Error("recall needs a query with at least one word, or --window a:b");
      const limit = Math.min(Math.max(1, Math.trunc(opts.limit ?? DEFAULT_LIMIT)), MAX_LIMIT);
      rows = db
        // The snippet is the part of the text that holds the most different query words.
        .prepare("SELECT seq, role, ts, text, snippet(turns, 3, '', '', '', 32) AS part FROM turns WHERE turns MATCH ? ORDER BY bm25(turns), seq LIMIT ?")
        .all(expr, limit);
    }
    return {
      file,
      total: turns.length,
      turns: rows.map((r) => ({
        seq: Number(r.seq),
        role: r.role as SessionTurn["role"],
        ts: r.ts ? String(r.ts) : null,
        text: String(r.text),
        ...(r.part === undefined ? {} : { at: String(r.text).indexOf(String(r.part)) }),
      })),
    };
  } finally {
    db.close();
  }
}

/** A window shows the whole turn; a hit shows the part around its best match. */
function excerpt(t: RecallTurn): string {
  const text = redactSecrets(t.text); // before cutting, so no secret loses its label
  const max = t.at === undefined ? MAX_OUTPUT_CHARS : MAX_HIT_CHARS;
  if (text.length <= max) return text;
  const at = redactSecrets(t.text.slice(0, t.at ?? 0)).length;
  const start = Math.max(0, Math.min(at - max / 4, text.length - max));
  return (start > 0 ? "\u2026" : "") + text.slice(start, start + max) + (start + max < text.length ? "\u2026" : "");
}

/** Render a result as plain text: redacted, and ended between two turns when it gets too long. */
export function formatRecall(result: RecallResult): string {
  const blocks: string[] = [];
  let size = 0;
  for (const t of result.turns) {
    const block = `## turn ${t.seq} · ${t.role}${t.ts ? ` · ${t.ts}` : ""}\n${excerpt(t)}`;
    size += block.length;
    if (blocks.length > 0 && size > MAX_OUTPUT_CHARS) break;
    blocks.push(block);
  }
  const head = `recall: ${result.file} (${result.total} turns, ${blocks.length} shown)`;
  if (blocks.length === 0) return `${head}\nNo matching turns.`;
  const [next, ...others] = result.turns.slice(blocks.length);
  if (next) {
    blocks.push(next.at === undefined
      ? `Stopped before turn ${next.seq}. Read on with window ${next.seq}:${(others.at(-1) ?? next).seq}.`
      : `${others.length + 1} more matches not shown. Use a narrower query.`);
  }
  return [head, ...blocks].join("\n\n");
}

/** CLI entry point. */
export async function recall(query: string | undefined, opts: RecallOpts = {}): Promise<void> {
  try {
    console.log(formatRecall(await recallTurns(query ?? "", opts)));
  } catch (err) {
    console.error(`handoff recall: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
