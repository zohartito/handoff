import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveHandoffPaths } from "../src/format/paths.js";
import { init } from "../src/commands/init.js";
import { hook } from "../src/commands/hook.js";
import { buildCheckedPrimer } from "../src/commands/prime.js";
import { buildRecallIndex, formatRecall, recallTurns } from "../src/commands/recall.js";
import { dispatch } from "../src/mcp/server.js";

/**
 * A long session (6 compactions, >200 spoken turns) with two side requests
 * made early on and never repeated — the shape of the November 2026 302A
 * replay, where the post-compaction primer kept 0 of 2 such requests.
 */
const ASK_A = "Side request: when you get to the export, name the CSV column settled_at_utc instead of date.";
const ASK_B = "Also, before we ship, mirror the retry budget into the staging Grafana dashboard.";
/** Keys pasted without a label, and a password inside a database address. */
const BARE_KEYS = [
  "ghp_" + "a1B2".repeat(9), "sk-ant-" + "api03-x_Y9".repeat(4), "AKIA" + "ABCDEFGH12345678",
  "postgres://app:" + "hunter2@db.local/app",
];

function writeSession(dir: string): { file: string; seqA: number; seqB: number } {
  const lines: string[] = [];
  let seq = 0;
  let seqA = -1;
  let seqB = -1;
  const ts = (i: number) => new Date(Date.UTC(2026, 10, 16, 9, 0, i)).toISOString();
  for (let i = 0; i < 130; i++) {
    let user = `Continue with step ${i} of the refactor of module ${i % 7}.`;
    if (i === 11) { user = ASK_A; seqA = seq; }
    if (i === 37) { user = ASK_B; seqB = seq; }
    // Built from parts: written out whole, the secret scan takes them for real keys.
    if (i === 50) user = `Use this for the client: API_KEY=${"sk-live-" + "0123456789abcdef"}`;
    if (i === 51) user = `Rotate these: ${BARE_KEYS.join(" and ")}`;
    lines.push(JSON.stringify({ type: "user", timestamp: ts(2 * i), cwd: dir, sessionId: "s-recall", message: { role: "user", content: user } }));
    seq++;
    lines.push(JSON.stringify({
      type: "assistant",
      timestamp: ts(2 * i + 1),
      message: { role: "assistant", content: [{ type: "text", text: `Done with step ${i}; tests pass.` }] },
    }));
    seq++;
    if (i % 20 === 19 && i < 120) {
      lines.push(JSON.stringify({ type: "system", subtype: "compact_boundary", timestamp: ts(2 * i + 1) }));
    }
  }
  const file = join(dir, "session.jsonl");
  writeFileSync(file, lines.join("\n") + "\n");
  return { file, seqA, seqB };
}

test("baseline: compact primer after pre-compact capture keeps 0 of 2 side requests; recall finds both in the top 3", async () => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-recall-"));
  const { file, seqA, seqB } = writeSession(dir);
  const origLog = console.log;
  console.log = () => {};
  try {
    await init({ cwd: dir });
  } finally {
    console.log = origLog;
  }
  const paths = resolveHandoffPaths(dir);
  await hook({ event: "pre-compact", cwd: dir, payload: { transcript_path: file, cwd: dir } });
  const primer = await buildCheckedPrimer(paths, "claude-code", { mode: "compact" });
  const kept = [ASK_A, ASK_B].filter((ask) => primer.includes(ask)).length;
  assert.equal(kept, 0, "baseline primer should not carry the side requests");

  const handoffBefore = readdirSync(paths.dir).sort();
  for (const [query, ask, seq] of [
    ["CSV column name for the export", ASK_A, seqA],
    ["retry budget Grafana dashboard", ASK_B, seqB],
  ] as const) {
    const result = await recallTurns(query, { session: file, cwd: dir, limit: 3 });
    assert.ok(result.total >= 200, `expected >=200 turns, got ${result.total}`);
    const hit = result.turns.find((t) => t.seq === seq);
    assert.ok(hit, `turn ${seq} should be in the top 3 for "${query}"`);
    assert.equal(hit!.text, ask);
    assert.equal(hit!.role, "user");
    assert.ok(formatRecall(result).includes(`## turn ${seq} · user`));
    // Deterministic: the same query returns the same output.
    const again = await recallTurns(query, { session: file, cwd: dir, limit: 3 });
    assert.equal(formatRecall(again), formatRecall(result));
  }
  assert.deepEqual(readdirSync(paths.dir).sort(), handoffBefore, "recall must not write to .handoff/");
});

test("recall --window reads turns verbatim and output is redacted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-recall-"));
  const { file, seqA } = writeSession(dir);
  const window = await recallTurns("", { session: file, cwd: dir, window: `${seqA - 1}:${seqA + 1}` });
  assert.deepEqual(window.turns.map((t) => t.seq), [seqA - 1, seqA, seqA + 1]);
  assert.equal(window.turns[1]!.text, ASK_A);

  const secret = formatRecall(await recallTurns("client API_KEY", { session: file, cwd: dir, limit: 1 }));
  assert.ok(secret.includes("API_KEY=[REDACTED]"), secret);
  assert.ok(!secret.includes("0123456789abcdef"));
  const bare = formatRecall(await recallTurns("rotate these", { session: file, cwd: dir, limit: 1 }));
  assert.ok(bare.includes("Rotate these: [REDACTED] and [REDACTED] and [REDACTED] and postgres://[REDACTED]@db.local/app"), bare);
  assert.ok(readdirSync(dir).every((f) => f !== ".handoff"), "recall must not create .handoff/");
});

test("recall reads a session past the 20,000 lines that automatic capture stops at", async () => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-recall-"));
  const file = join(dir, "long.jsonl");
  const ask = JSON.stringify({ type: "user", timestamp: "2026-11-16T09:00:00.000Z", message: { role: "user", content: ASK_A } });
  writeFileSync(file, '{"type":"progress"}\n'.repeat(20_050) + ask + "\n");
  const r = await recallTurns("CSV column", { session: file, cwd: dir });
  assert.equal(r.turns[0]?.text, ASK_A);
});

test("recall rejects a session that is neither a .jsonl path nor an id, and rounds a fractional limit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-recall-"));
  const { file } = writeSession(dir);
  mkdirSync(join(dir, "logs"));
  for (const session of ["", ".", "logs", "../other-project/0f3c2d1e"]) {
    await assert.rejects(recallTurns("step", { session, cwd: dir }), /no Claude Code session found/, session);
  }
  assert.equal((await recallTurns("step", { session: file, cwd: dir, limit: 1.5 })).turns.length, 1);
});

test("recall index is query-only and treats query text as words, not FTS syntax", async () => {
  const db = buildRecallIndex([{ role: "user", ts: null, text: "hello world" }]);
  assert.throws(() => db.exec("INSERT INTO turns (seq, role, ts, text) VALUES (1, 'user', '', 'x')"));
  db.close();
  const dir = mkdtempSync(join(tmpdir(), "handoff-recall-"));
  const { file, seqB } = writeSession(dir);
  const r = await recallTurns('Grafana" OR (NEAR', { session: file, cwd: dir, limit: 1 });
  assert.equal(r.turns[0]!.seq, seqB);
});

test("MCP handoff_recall returns the verbatim turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-recall-"));
  const { file, seqB } = writeSession(dir);
  const res = (await dispatch(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "handoff_recall", arguments: { query: "staging Grafana", session: file, limit: 3 } } },
    { projectRoot: dir, paths: resolveHandoffPaths(dir) },
    "test",
  )) as any;
  assert.equal(res.result.isError, false);
  const text = res.result.content[0].text as string;
  assert.ok(text.includes(`## turn ${seqB} · user`));
  assert.ok(text.includes(ASK_B));
});
