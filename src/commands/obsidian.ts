import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { withFileLock } from "../util/lock.js";
import { basename, resolve } from "node:path";
import { resolveHandoffPaths } from "../format/paths.js";
import { appendLine, readForUpdate, ensureDir, writeJson } from "../util/fs.js";
import { splitEntries } from "./prime.js";

export interface ObsidianOpts {
  /** Explicit vault path; falls back to env HANDOFF_OBSIDIAN_VAULT. */
  vault?: string;
  /** Project path; defaults to cwd. */
  project?: string;
}

export type ObsidianCounts = {
  daily: number;
  decisions: number;
  corrections: number;
  skipped: number;
};

/**
 * `handoff obsidian sync` — mirror the current project's `.handoff/` into an
 * Obsidian vault as per-day / per-decision / per-correction notes.
 *
 * Output layout inside the vault:
 *   Daily/YYYY-MM-DD.md                          (appended per run)
 *   Decisions/YYYY-MM-DD_<slug>_<decision>.md    (one per decision entry)
 *   Rules/<slug>__<correction>.md                (one per correction entry)
 *
 * Idempotent within a minute for the Daily note; decisions/corrections are
 * updated only when the vault still matches the previous export.
 */
export async function obsidian(opts: ObsidianOpts = {}): Promise<ObsidianCounts> {
  const vault = resolveVault(opts.vault);
  const projectPath = opts.project ? resolve(opts.project) : process.cwd();
  const slug = slugify(basename(projectPath));
  const paths = resolveHandoffPaths(projectPath);

  const indexPath = resolve(paths.dir, "obsidian-ids.json");
  return withFileLock(indexPath, () => syncProject(vault, projectPath, slug, indexPath));
}

type NoteId = { id: string; date: string; exported?: string };
type Index = { project: string; notes: Record<string, NoteId> };

async function loadIndex(path: string): Promise<Index> {
  try {
    await fs.lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return { project: randomUUID(), notes: {} };
  }
  const raw = await readForUpdate(path);
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  try {
    const index: Index = JSON.parse(raw);
    if (typeof index?.project === "string" && uuid.test(index.project) &&
        index.notes && typeof index.notes === "object" && !Array.isArray(index.notes) &&
        Object.values(index.notes).every(n => typeof n?.id === "string" && uuid.test(n.id) &&
          typeof n.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(n.date))) return index;
  } catch { /* The index must be recovered, never silently replaced. */ }
  throw new Error(`Cannot sync: invalid Obsidian note index at ${path}`);
}

async function syncProject(vault: string, projectPath: string, slug: string, indexPath: string): Promise<ObsidianCounts> {
  const paths = resolveHandoffPaths(projectPath);
  const index = await loadIndex(indexPath);
  const now = new Date();
  const date = isoDate(now);
  const time = hhmm(now);

  // Read .handoff/ sources.
  const taskRaw = await readForUpdate(paths.task);
  const attemptsRaw = await readForUpdate(paths.attempts);
  const decisionsRaw = await readForUpdate(paths.decisions);
  const correctionsRaw = await readForUpdate(paths.corrections);

  const attempts = splitEntries(attemptsRaw);
  const decisions = splitEntries(decisionsRaw);
  const corrections = splitEntries(correctionsRaw);

  let skipped = 0;

  // Ensure vault subdirs exist.
  const dailyDir = resolve(vault, "Daily");
  const decisionsDir = resolve(vault, "Decisions");
  const rulesDir = resolve(vault, "Rules");
  await ensureDir(dailyDir);
  await ensureDir(decisionsDir);
  await ensureDir(rulesDir);

  // Persist identities separately from mutable prose and sync dates. Timestamp
  // occurrence distinguishes even entries logged in the same millisecond.
  const identify = (entries: string[], kind: string) => {
    const seen = new Map<string, number>();
    return entries.map((entry) => {
      const heading = entry.match(/^## (.+)$/m)?.[1] ?? "seed";
      const occurrence = (seen.get(heading) ?? 0) + 1;
      seen.set(heading, occurrence);
      const key = JSON.stringify([kind, heading, occurrence]);
      return index.notes[key] ??= { id: randomUUID(), date: heading.match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? date };
    });
  };
  const ids = { project: index.project, decisions: identify(decisions, "decision"), corrections: identify(corrections, "correction") };
  // Reserve stable names before creating any vault file, including on an interrupted sync.
  await writeJson(indexPath, index);

  // Append only the new block. Independent projects share this daily file.
  const dailyPath = resolve(dailyDir, `${date}.md`);
  const block = renderDailyBlock({
    slug,
    time,
    task: taskRaw,
    attempts,
    decisions,
    corrections,
  });
  const marker = `<!-- handoff:${index.project}:${time} -->`;
  const dailyWritten = await withFileLock(dailyPath, async () => {
    const current = await readForUpdate(dailyPath);
    // A same-minute export from an older CLI has no project marker.
    const legacyBlock = current.includes(block) && !current.includes(`${block}\n<!-- handoff:`);
    if (current.includes(marker) || legacyBlock) return 0;
    const prefix = current ? (current.endsWith("\n") ? "" : "\n") : `# ${date}\n`;
    await appendLine(dailyPath, `${prefix}\n${block}\n${marker}`);
    return 1;
  });
  if (!dailyWritten) skipped += 1;

  let decisionsWritten = 0;
  let correctionsWritten = 0;
  const conflicts: string[] = [];
  const syncNote = async (file: string, body: string, id: NoteId) => {
    try {
      return await writeIfChanged(file, body, id);
    } catch (err) {
      if (!(err instanceof NoteConflict)) throw err;
      conflicts.push(err.message);
      return false;
    }
  };
  try {
    // Decisions → one file per entry.
    for (const [i, entry] of decisions.entries()) {
      const identity = ids.decisions[i];
      const file = resolve(decisionsDir, `${identity.date}_${slug}_${ids.project}_${identity.id}.md`);
      const body = renderDecisionNote({ projectPath, slug, date: identity.date, entry });
      const wrote = await syncNote(file, body, identity);
      if (wrote) decisionsWritten += 1;
      else skipped += 1;
    }

    // Corrections → Rules, one file per entry.
    for (const [i, entry] of corrections.entries()) {
      const file = resolve(rulesDir, `${slug}__${ids.project}_${ids.corrections[i].id}.md`);
      const body = renderRuleNote({ projectPath, slug, entry });
      const wrote = await syncNote(file, body, ids.corrections[i]);
      if (wrote) correctionsWritten += 1;
      else skipped += 1;
    }
  } finally {
    // An edited or unavailable note must not invalidate earlier successful exports.
    await writeJson(indexPath, index);
  }
  if (conflicts.length) throw new NoteConflict(conflicts.join("\n"));

  const counts: ObsidianCounts = {
    daily: dailyWritten,
    decisions: decisionsWritten,
    corrections: correctionsWritten,
    skipped,
  };
  console.log(
    `obsidian sync: ${counts.daily} daily, ${counts.decisions} decisions, ${counts.corrections} rules, ${counts.skipped} skipped`,
  );
  return counts;
}

function resolveVault(explicit: string | undefined): string {
  const candidate = explicit ?? process.env.HANDOFF_OBSIDIAN_VAULT;
  if (!candidate) {
    throw new Error(
      "no vault configured; pass --vault or set HANDOFF_OBSIDIAN_VAULT",
    );
  }
  return resolve(candidate);
}

/**
 * Slug from an arbitrary string: lowercase, non-alphanumeric → `-`, collapse
 * runs, trim leading/trailing dashes.
 */
export function slugify(input: string): string {
  const lower = (input || "").toLowerCase();
  const replaced = lower.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return replaced || "project";
}

/**
 * Slug from the first non-empty line of an entry, clipped to ~50 chars.
 * Strips leading `## <iso-ts>` lines and markdown bold markers so the slug
 * reflects the entry's *content*, not the timestamp header.
 */
export function slugifyEntry(entry: string): string {
  const lines = entry.split("\n").map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    // Skip the timestamp header (e.g. "## 2026-04-16T12:00:00Z").
    if (/^##\s+\d{4}-\d{2}-\d{2}T/.test(line)) continue;
    // Strip leading markdown emphasis like "**chose:**", "**agent did:**".
    const bare = line.replace(/\*\*[^*]+\*\*:?\s*/g, "").trim();
    const source = bare || line;
    const slug = slugify(source.slice(0, 60));
    if (slug) return slug.slice(0, 50).replace(/-+$/g, "") || "entry";
  }
  return "entry";
}

function renderDailyBlock(args: {
  slug: string;
  time: string;
  task: string;
  attempts: string[];
  decisions: string[];
  corrections: string[];
}): string {
  const taskSnippet = args.task
    ? args.task.replace(/\s+$/g, "").slice(0, 500)
    : "_(no task)_";
  const latest = (entries: string[]) =>
    entries.length === 0
      ? ["- _(none)_"]
      : entries.slice(-3).map((e) => `- ${firstMeaningfulLine(e)}`);
  const lines: string[] = [
    `## handoff: ${args.slug} — ${args.time}`,
    ``,
    `**Task:**`,
    ``,
    taskSnippet,
    ``,
    `**Counts:** ${args.attempts.length} attempts / ${args.decisions.length} decisions / ${args.corrections.length} corrections`,
    ``,
    `**Latest attempts:**`,
    ...latest(args.attempts),
    ``,
    `**Latest decisions:**`,
    ...latest(args.decisions),
    ``,
    `**Latest corrections:**`,
    ...latest(args.corrections),
    ``,
  ];
  return lines.join("\n");
}

function renderDecisionNote(args: {
  projectPath: string;
  slug: string;
  date: string;
  entry: string;
}): string {
  return [
    `# Decision — ${args.slug}`,
    ``,
    `- **Project**: \`${args.projectPath}\``,
    `- **Date**: ${args.date}`,
    ``,
    args.entry.trim(),
    ``,
  ].join("\n");
}

function renderRuleNote(args: {
  projectPath: string;
  slug: string;
  entry: string;
}): string {
  return [
    `# Rule — ${args.slug}`,
    ``,
    `- **Project**: \`${args.projectPath}\``,
    ``,
    args.entry.trim(),
    ``,
  ].join("\n");
}

class NoteConflict extends Error {}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Old exports without a fingerprint can be adopted only when their text matches. */
async function writeIfChanged(path: string, body: string, identity: NoteId): Promise<boolean> {
  let stat;
  try {
    stat = await fs.lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    await fs.writeFile(path, body, { flag: "wx" });
    identity.exported = digest(body);
    return true;
  }
  const conflict = new NoteConflict(`Obsidian note changed outside Handoff. Preserved ${path}. Reconcile the edits before syncing.`);
  if (!stat.isFile()) throw conflict;
  const current = await readForUpdate(path);
  if (current === body || stripSyncedFooter(current) === body) {
    identity.exported = digest(current);
    return false;
  }
  if (identity.exported !== digest(current)) throw conflict;
  const next = `${body.trimEnd()}\n\n_Last synced: ${new Date().toISOString()}_\n`;
  const temporary = `${path}.${randomUUID()}.tmp`;
  const handle = await fs.open(temporary, "wx", stat.mode & 0o777);
  try {
    await handle.writeFile(next);
    await handle.sync();
    await handle.close();
    if (await readForUpdate(path) !== current) throw conflict;
    await fs.rename(temporary, path);
    identity.exported = digest(next);
    return true;
  } finally {
    await handle.close();
    await fs.unlink(temporary).catch(() => {});
  }
}

function stripSyncedFooter(s: string): string {
  return s.replace(/\n_Last synced: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z_\n$/, "");
}

function firstMeaningfulLine(entry: string): string {
  const lines = entry.split("\n").map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    if (/^##\s+\d{4}-\d{2}-\d{2}T/.test(line)) continue;
    return line.length > 120 ? line.slice(0, 117) + "..." : line;
  }
  return "(empty entry)";
}

function isoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function hhmm(d: Date): string {
  const h = String(d.getHours()).padStart(2, "0");
  const m = String(d.getMinutes()).padStart(2, "0");
  return `${h}:${m}`;
}
