/** Keys that are recognizable by their prefix, so they need no label such as `API_KEY=`. */
const KEY_FORMATS = new RegExp(
  "\\b(?:sk-[\\w-]{16,}|[rs]k_(?:live|test)_\\w{16,}|whsec_\\w{20,}|gh[opsru]_\\w{20,}|github_pat_\\w{20,}|glpat-[\\w-]{16,}|xox[a-z]-[\\w-]{10,}|" +
  "A[KS]IA[0-9A-Z]{16}|AIza[\\w-]{30,}|npm_\\w{30,}|hf_\\w{30,}|lin_api_\\w{30,}|" +
  "eyJ[\\w-]{10,}\\.eyJ[\\w-]{10,}\\.[\\w-]+)",
  "g",
);

/** Scrub common credential forms before transcript text is stored or printed. */
export function redactSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[REDACTED PRIVATE KEY]")
    .replace(/(\b(?:proxy-)?authorization["']?\s*[:=]\s*["']?)(?:Bearer|Basic)\s+[^\s"'`]+/gi, "$1[REDACTED]")
    .replace(/\bBearer\s+[^\s"'`]+/gi, "Bearer [REDACTED]")
    .replace(/(\b[A-Z0-9_-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|ACCESS[_-]?KEY|CREDENTIAL)[A-Z0-9_-]*\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s;,]+)/gi, "$1[REDACTED]")
    .replace(/(\b[a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/@]*:[^\s/]+@/gi, "$1[REDACTED]@")
    .replace(KEY_FORMATS, "[REDACTED]");
}
