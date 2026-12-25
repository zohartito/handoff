import { redactSecrets } from "../util/redact.js";
import { resolveHandoffPaths } from "../format/paths.js";
import { appendLine, exists, readOrEmpty, writeFileSafe } from "../util/fs.js";
import { withFileLock } from "../util/lock.js";
import { hashEntry, registerSeenHash } from "../util/capture-state.js";
import { captureEvidence } from "./evidence.js";
import { normalizeKey, revokeActiveByKey } from "./revocation.js";

type AttemptOpts = {
  what: string;
  error?: string;
  fix?: string;
  summary?: string;
  cwd?: string;
  /** "auto" tags the entry as auto-captured; anything else is manual. */
  source?: "auto" | "manual";
  /** Suppress the success console.log (used by the Stop-hook auto path). */
  quiet?: boolean;
  /** Files the failure depends on, hashed so a later edit flags the entry stale. */
  evidence?: string[];
  /** Attempt key: a newer attempt under the same key retires older active ones. */
  key?: string;
};

export async function attempt(opts: AttemptOpts): Promise<void> {
  const cwd = opts.cwd ?? process.cwd();
  const paths = resolveHandoffPaths(cwd);

  if (!(await exists(paths.dir))) {
    console.error(".handoff/ not initialized. run `handoff init` first.");
    process.exitCode = 1;
    return;
  }

  const isAuto = opts.source === "auto";
  if (isAuto) {
    opts = { ...opts,
      what: redactSecrets(opts.what),
      error: opts.error ? redactSecrets(opts.error) : undefined,
      fix: opts.fix ? redactSecrets(opts.fix) : undefined,
      summary: opts.summary ? redactSecrets(opts.summary) : undefined,
    };
  }
  const evidence = await captureEvidence(paths.root, opts.evidence);
  const key = opts.key?.trim() ? normalizeKey(opts.key) : undefined;
  const ts = new Date().toISOString();
  const entry = [
    `## ${ts}`,
    ``,
    isAuto ? `**source:** auto\n` : null,
    key ? `**key:** ${key}\n` : null,
    `**tried:** ${opts.what}`,
    ...evidence,
    opts.error ? `\n**error:**\n\n\`\`\`\n${opts.error.trim()}\n\`\`\`` : null,
    opts.fix ? `\n**fix:** ${opts.fix}` : null,
    opts.summary ? `\n**summary:** ${opts.summary}` : null,
    ``,
    `---`,
    ``,
  ]
    .filter(Boolean)
    .join("\n");

  await withFileLock(paths.attempts, async () => {
    // Revoke-then-append under one lock, mirroring decide/correct: a keyed
    // attempt retires older active attempts under the same key (marked in
    // place, kept for audit) so a superseded failure stops being primed.
    if (key) {
      const raw = await readOrEmpty(paths.attempts);
      const res = revokeActiveByKey(raw, key, ts, ts);
      if (res.revokedIds.length > 0) await writeFileSafe(paths.attempts, res.updated);
    }
    await appendLine(paths.attempts, "\n" + entry);
  });

  // Manual entries register their hash so a later auto Stop won't re-log them.
  // Best-effort: dedup state must never break the logging command.
  if (!isAuto) {
    try {
      await registerSeenHash(paths.captureState, hashEntry("attempt", [opts.what]));
    } catch {
      /* dedup is advisory only */
    }
  }

  if (!opts.quiet) console.log(`logged attempt at ${ts}`);
}
