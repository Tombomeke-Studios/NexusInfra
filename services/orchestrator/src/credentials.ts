import type { CredentialKind, CredentialRecord } from './types.js';

// Logins the panel holds for something outside it (the `Credential` store), the
// pure half: what a registry host is, which host an image is pulled from, what
// a request to add or change a login may say, and what of a login is ever shown.
//
// Panel-wide and kept by administrators (`registries.manage`); attaching one to
// a server is `registries.use`. The secret is sealed with SECRETS_KEY
// (secretBox.ts) and is **never** part of an answer — `publicCredential` is the
// one shape a login leaves the orchestrator in.

export const CREDENTIAL_KINDS: readonly CredentialKind[] = ['registry', 'git', 'dns'];
/** Kinds a request may ask for today; `git` and `dns` are reserved for what comes later. */
export const ACCEPTED_KINDS: readonly CredentialKind[] = ['registry'];

export const DOCKER_HUB = 'docker.io';
/** Names Docker Hub goes by; a login for any of them is a Docker Hub login. */
const DOCKER_HUB_ALIASES = new Set(['docker.io', 'index.docker.io', 'registry-1.docker.io', 'registry.hub.docker.com', 'hub.docker.com']);

const MAX_LABEL = 64;
const MAX_USERNAME = 256;
/** Registry tokens can be long (JWT-shaped), but not this long. */
const MAX_SECRET = 8192;

// A host name or IPv4 address with an optional port, or a bracketed IPv6 one.
const HOST_RE = /^(?:(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/;

/**
 * A registry host as it is stored and compared: lower case, no scheme or path,
 * Docker Hub always `docker.io`. Null for anything that is not a host.
 */
export function normalizeRegistryHost(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let text = raw.trim().toLowerCase();
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  text = text.replace(/\/.*$/, '');
  if (!text || text.length > 253 || !HOST_RE.test(text)) return null;
  const port = /:(\d+)$/.exec(text)?.[1];
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return null;
  return DOCKER_HUB_ALIASES.has(text) ? DOCKER_HUB : text;
}

/** The associated data a login's secret is sealed with: which row, and what it is for. */
export function credentialAad(id: string, kinds: readonly CredentialKind[]): string {
  return `nexusinfra.credential:${id}:${[...kinds].sort().join(',')}`;
}

export interface CredentialInput {
  label?: string;
  kinds?: CredentialKind[];
  host?: string;
  username?: string;
  /** Present only when a new secret was typed; a blank keeps the stored one. */
  secret?: string;
}

// eslint-disable-next-line no-control-regex
const hasControl = (s: string) => /[\u0000-\u001f\u007f]/.test(s);

/**
 * A request to add (`partial: false`) or change a login, checked. On a change
 * only what is given is checked; an empty secret means "keep the stored one".
 */
export function parseCredentialInput(body: unknown, partial: boolean): { ok: true; input: CredentialInput } | { ok: false; error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const input: CredentialInput = {};

  if (b.label !== undefined || !partial) {
    const label = typeof b.label === 'string' ? b.label.trim() : '';
    if (!label && !partial) {
      // A label is optional when adding: the host says enough.
    } else if (!label || label.length > MAX_LABEL || hasControl(label)) {
      return { ok: false, error: `label must be 1 to ${MAX_LABEL} characters` };
    }
    if (label) input.label = label;
  }

  if (b.kinds !== undefined) {
    if (!Array.isArray(b.kinds) || b.kinds.length === 0) return { ok: false, error: 'kinds must be a list' };
    const kinds = [...new Set(b.kinds)];
    const bad = kinds.find((k) => !(ACCEPTED_KINDS as readonly unknown[]).includes(k));
    if (bad !== undefined) return { ok: false, error: `kinds may only be ${ACCEPTED_KINDS.join(', ')} for now` };
    input.kinds = kinds as CredentialKind[];
  } else if (!partial) {
    input.kinds = ['registry'];
  }

  if (b.host !== undefined || !partial) {
    const host = normalizeRegistryHost(b.host);
    if (!host) return { ok: false, error: 'host must be a registry address, such as ghcr.io or registry.example.com:5000' };
    input.host = host;
  }

  if (b.username !== undefined || !partial) {
    const username = typeof b.username === 'string' ? b.username.trim() : '';
    if (!username || username.length > MAX_USERNAME || hasControl(username)) return { ok: false, error: 'username is required' };
    input.username = username;
  }

  if (b.secret !== undefined || !partial) {
    if (typeof b.secret !== 'string') return { ok: false, error: 'secret (the password or token) is required' };
    // Never trimmed inside: a token is what it is. Surrounding whitespace is a paste.
    const secret = b.secret.trim();
    // eslint-disable-next-line no-control-regex
    if (secret.length > MAX_SECRET || /[\u0000\r\n]/.test(secret)) return { ok: false, error: 'that password or token cannot be right' };
    if (!secret && !partial) return { ok: false, error: 'secret (the password or token) is required' };
    if (secret) input.secret = secret;
  }

  if (!partial && !input.label) input.label = input.host;
  return { ok: true, input };
}

/** A login as the panel may see it: everything but the secret, which is only said to be set. */
export interface PublicCredential {
  id: string;
  label: string;
  kinds: CredentialKind[];
  host: string;
  username: string;
  hasSecret: true;
  createdBy: string;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
  lastTestedAt: string | null;
  lastTestResult: CredentialRecord['lastTestResult'];
  lastTestMessage: string | null;
  lastUsedAt: string | null;
}

/** The one way a login leaves the orchestrator. Built field by field, so a new column is not shown until added here. */
export function publicCredential(row: CredentialRecord, names: (userId: string | null) => string | null = (id) => id): PublicCredential {
  return {
    id: row.id,
    label: row.label,
    kinds: [...row.kinds],
    host: row.host,
    username: row.username,
    hasSecret: true,
    createdBy: names(row.createdBy) ?? 'a deleted account',
    updatedBy: row.updatedBy ? (names(row.updatedBy) ?? 'a deleted account') : null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastTestedAt: row.lastTestedAt,
    lastTestResult: row.lastTestResult,
    lastTestMessage: row.lastTestMessage,
    lastUsedAt: row.lastUsedAt,
  };
}

/** What someone who may only attach logins sees: enough to pick one, nothing about who or how. */
export function pickableCredential(row: CredentialRecord): { id: string; label: string; host: string } {
  return { id: row.id, label: row.label, host: row.host };
}

/**
 * The registry an image is pulled from, by Docker's own rule: the first part of
 * the name is a registry when there is more than one part and it has a dot, a
 * port or is `localhost`; otherwise the image is on Docker Hub. So `nginx` and
 * `grafana/grafana` are `docker.io`, `ghcr.io/me/app:1` is `ghcr.io`.
 */
export function registryHostOf(image: string): string {
  const name = image.trim().toLowerCase().split('@')[0];
  const slash = name.indexOf('/');
  if (slash > 0) {
    const first = name.slice(0, slash);
    if (first.includes('.') || first.includes(':') || first === 'localhost') return normalizeRegistryHost(first) ?? first;
  }
  return DOCKER_HUB;
}

/**
 * The repository path on its registry, without tag or digest: what a token is
 * asked for and whose tags are listed. A one-part Docker Hub name is under
 * `library/`, as Docker Hub keeps the official images.
 */
export function registryRepoOf(image: string): string | null {
  const text = image.trim().toLowerCase().split('@')[0];
  if (!text) return null;
  const host = registryHostOf(text);
  let path = text;
  const slash = text.indexOf('/');
  if (slash > 0) {
    const first = text.slice(0, slash);
    if (first.includes('.') || first.includes(':') || first === 'localhost') path = text.slice(slash + 1);
  }
  // A tag follows the last colon after the last slash.
  const lastSlash = path.lastIndexOf('/');
  const colon = path.indexOf(':', lastSlash + 1);
  if (colon >= 0) path = path.slice(0, colon);
  if (!path || !/^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/.test(path)) return null;
  if (host === DOCKER_HUB && !path.includes('/')) path = `library/${path}`;
  return path;
}

/** Whether a login may be used to pull `image`: it is a registry login for that image's host. */
export function credentialFits(credential: Pick<CredentialRecord, 'kinds' | 'host'>, image: string): boolean {
  return credential.kinds.includes('registry') && credential.host === registryHostOf(image);
}

