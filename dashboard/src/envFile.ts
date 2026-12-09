/**
 * A server's environment variables in the panel, the pure half of `EnvEditor`:
 * reading and writing `.env` text, the rows the editor shows, and which names
 * look secret. The API checks everything again (`orchestrator/src/envVars.ts`);
 * the name rule here mirrors it so a mistake is shown before saving.
 */

export interface EnvRow {
  key: string;
  value: string;
  /** Masked in the panel (`secretEnvKeys`). */
  secret: boolean;
}

/** Letters, digits, `_` and `.`, not starting with a digit — as the API. */
export function isEnvName(name: string): boolean {
  return name.length <= 128 && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(name);
}

/**
 * A name that probably holds a secret: password, secret, token, private,
 * credential, or KEY as a word of its own (`API_KEY`, not `KEYBOARD`). Only a
 * starting guess for a pasted or new variable; the person can change it.
 */
export function looksSecret(name: string): boolean {
  const n = name.toUpperCase();
  return /SECRET|TOKEN|PRIVATE|CREDENTIAL/.test(n) || /(^|[_.])(PASS|PASSWD|PASSWORD|PWD|KEY)($|[_.])/.test(n);
}

export interface ParsedDotEnv {
  /** In file order, a name given twice kept once (its last value, in its last place). */
  entries: Array<[string, string]>;
  /** What was skipped or overridden, for the person to see. */
  notes: string[];
}

function unescapeDouble(s: string): string {
  return s.replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c));
}

/**
 * Read `.env` text: `KEY=value` lines, `export ` in front, `#` comments (whole
 * lines, or after a space at the end of an unquoted value), single quotes taken
 * literally, double quotes with `\n` `\"` `\\` escapes. A value spread over
 * several lines is not read — it is skipped and said, never guessed at.
 */
export function parseDotEnv(text: string): ParsedDotEnv {
  const found = new Map<string, string>();
  const notes: string[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const body = line.replace(/^export\s+/, '');
    const eq = body.indexOf('=');
    if (eq < 0) {
      notes.push(`Line ${i + 1} has no "=" — skipped.`);
      return;
    }
    const key = body.slice(0, eq).trim();
    let rest = body.slice(eq + 1).trim();
    let value: string;
    const quote = rest[0];
    if (quote === '"' || quote === "'") {
      // The closing quote: the first one not escaped (single quotes have no escapes).
      let end = -1;
      for (let j = 1; j < rest.length; j++) {
        if (quote === '"' && rest[j] === '\\') {
          j++;
          continue;
        }
        if (rest[j] === quote) {
          end = j;
          break;
        }
      }
      if (end < 0) {
        notes.push(`Line ${i + 1}: a value over several lines is not supported — skipped.`);
        return;
      }
      const inner = rest.slice(1, end);
      value = quote === '"' ? unescapeDouble(inner) : inner;
    } else {
      const hash = rest.search(/\s#/);
      if (hash >= 0) rest = rest.slice(0, hash);
      value = rest.trim();
    }
    if (found.has(key)) {
      notes.push(`${key} is set twice — the last one is kept.`);
      found.delete(key);
    }
    found.set(key, value);
  });
  return { entries: [...found.entries()], notes };
}

/** `.env` text that `parseDotEnv` reads back to the same entries. */
export function toDotEnv(entries: Array<[string, string]>): string {
  return entries
    .map(([key, value]) => {
      const plain = value === '' || (/^[^\s"'#\\]*$/.test(value) && !value.includes(' #'));
      if (plain) return `${key}=${value}`;
      const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
      return `${key}="${escaped}"`;
    })
    .join('\n');
}

export function rowsFromEnv(env: Record<string, string>, secretKeys: string[]): EnvRow[] {
  return Object.entries(env).map(([key, value]) => ({ key, value, secret: secretKeys.includes(key) }));
}

/** What to send: rows without a name or value are left out. */
export function rowsToEnv(rows: EnvRow[]): { env: Record<string, string>; secretEnvKeys: string[] } {
  const env: Record<string, string> = {};
  const secretEnvKeys: string[] = [];
  for (const r of rows) {
    const key = r.key.trim();
    if (!key) continue;
    env[key] = r.value;
    if (r.secret && !secretEnvKeys.includes(key)) secretEnvKeys.push(key);
  }
  return { env, secretEnvKeys };
}

/** Per row index, what is wrong with it; rows that are fine (or entirely empty) are absent. */
export function envRowProblems(rows: EnvRow[]): Record<number, string> {
  const problems: Record<number, string> = {};
  const seen = new Set<string>();
  rows.forEach((r, i) => {
    const key = r.key.trim();
    if (!key) {
      if (r.value !== '') problems[i] = 'Give this value a name.';
      return;
    }
    if (!isEnvName(key)) problems[i] = 'Letters, digits, _ and . only, not starting with a digit.';
    else if (seen.has(key)) problems[i] = `${key} is already set above.`;
    seen.add(key);
  });
  return problems;
}

/**
 * Bring parsed `.env` entries into the rows. `add` (a paste or an imported
 * file) sets the named variables and keeps the rest; `replace` (the text view)
 * makes the rows exactly the text. Either way a locked variable — one a
 * catalogue app keeps for itself — keeps its value and stays, and that is said.
 * A variable keeps its secret mark; a new one starts marked if its name looks secret.
 */
export function mergeEntries(
  rows: EnvRow[],
  entries: Array<[string, string]>,
  locked: string[],
  mode: 'add' | 'replace'
): { rows: EnvRow[]; notes: string[] } {
  const notes: string[] = [];
  const before = new Map(rows.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r]));
  const incoming = new Map(entries);
  const keep = (key: string, value: string): EnvRow => ({ key, value, secret: before.get(key)?.secret ?? looksSecret(key) });

  for (const key of locked) {
    const old = before.get(key);
    if (!old) continue;
    if (!incoming.has(key) && mode === 'replace') notes.push(`${key} is managed by NexusInfra for this app and was kept.`);
    else if (incoming.has(key) && incoming.get(key) !== old.value) notes.push(`${key} is managed by NexusInfra for this app and keeps its value.`);
    incoming.set(key, old.value);
  }

  if (mode === 'replace') {
    const out = [...incoming.entries()].map(([k, v]) => keep(k, v));
    // Locked ones the text left out go back where they were: first.
    const order = (r: EnvRow) => (locked.includes(r.key) && !entries.some(([k]) => k === r.key) ? 0 : 1);
    return { rows: out.sort((a, b) => order(a) - order(b)), notes };
  }
  const out = rows.filter((r) => r.key.trim() || r.value).map((r) => (incoming.has(r.key.trim()) ? keep(r.key.trim(), incoming.get(r.key.trim())!) : r));
  for (const [k, v] of incoming) if (!before.has(k)) out.push(keep(k, v));
  return { rows: out, notes };
}
