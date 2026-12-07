import { DOCKER_HUB } from './credentials.js';

// Talking to a container registry with a stored login, from the orchestrator:
// testing a login before it is saved, and listing an image's tags with it.
//
// The Registry v2 handshake, as Docker does it: `GET /v2/` answers 401 with a
// challenge — `Bearer realm=…,service=…` (Docker Hub, GHCR, GitLab, Harbor…)
// or `Basic` (a plain `registry:2` behind a password). For Bearer, the realm
// hands out a token for the username and password; for Basic they go straight
// to the registry. Over HTTPS only, and the realm too: a registry that asks for
// the password over plain HTTP is not given it.
//
// Private and LAN addresses are allowed — a registry on the LAN is the point —
// which is safe only because adding a login is for administrators.

export type RegistryFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface RegistryLogin {
  host: string;
  username: string;
  password: string;
}

export interface RegistryDeps {
  fetch?: RegistryFetch;
  timeoutMs?: number;
}

export type LoginTestResult = { result: 'ok' | 'unauthorized' | 'unreachable'; message: string };

const DEFAULT_TIMEOUT_MS = 10_000;

/** Where a registry's API is: Docker Hub's is not at docker.io. */
export function registryBaseUrl(host: string): string {
  return host === DOCKER_HUB ? 'https://registry-1.docker.io' : `https://${host}`;
}

export type AuthChallenge = { scheme: 'bearer'; realm: string; service: string | null; scope: string | null } | { scheme: 'basic' };

/** A `WWW-Authenticate` header, read. Null when it is neither Bearer nor Basic. */
export function parseAuthChallenge(header: string | null): AuthChallenge | null {
  if (!header) return null;
  const match = /^\s*(\w+)\s*(.*)$/s.exec(header);
  if (!match) return null;
  const scheme = match[1].toLowerCase();
  if (scheme === 'basic') return { scheme: 'basic' };
  if (scheme !== 'bearer') return null;
  const params: Record<string, string> = {};
  for (const m of match[2].matchAll(/(\w+)="([^"]*)"/g)) params[m[1].toLowerCase()] = m[2];
  if (!params.realm) return null;
  return { scheme: 'bearer', realm: params.realm, service: params.service ?? null, scope: params.scope ?? null };
}

const basic = (login: RegistryLogin) => `Basic ${Buffer.from(`${login.username}:${login.password}`, 'utf8').toString('base64')}`;

function reason(err: unknown): string {
  const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
  if (cause?.code) return cause.code;
  if (err instanceof Error && err.name === 'TimeoutError') return 'no answer in time';
  return err instanceof Error ? err.message : String(err);
}

/** A token from a Bearer realm, or what went wrong. Credentials go to an https realm only. */
async function bearerToken(
  challenge: Extract<AuthChallenge, { scheme: 'bearer' }>,
  login: RegistryLogin | null,
  scope: string | null,
  deps: Required<RegistryDeps>,
): Promise<{ token: string } | LoginTestResult> {
  let url: URL;
  try {
    url = new URL(challenge.realm);
  } catch {
    return { result: 'unreachable', message: 'the registry named a login service that is not an address' };
  }
  if (url.protocol !== 'https:' && login) return { result: 'unreachable', message: `the registry asks for the password over plain HTTP (${url.host}); it was not sent` };
  if (challenge.service) url.searchParams.set('service', challenge.service);
  if (scope) url.searchParams.set('scope', scope);
  let r: Response;
  try {
    r = await deps.fetch(url.toString(), { headers: login ? { authorization: basic(login) } : {}, signal: AbortSignal.timeout(deps.timeoutMs) });
  } catch (err) {
    return { result: 'unreachable', message: `could not reach the registry's login service ${url.host}: ${reason(err)}` };
  }
  if (r.status === 401 || r.status === 403) return { result: 'unauthorized', message: 'the registry refused this username and password' };
  if (!r.ok) return { result: 'unreachable', message: `the registry's login service answered ${r.status}` };
  const body = (await r.json().catch(() => ({}))) as { token?: unknown; access_token?: unknown };
  const token = typeof body.token === 'string' ? body.token : typeof body.access_token === 'string' ? body.access_token : null;
  if (!token) return { result: 'unreachable', message: "the registry's login service gave no token" };
  return { token };
}

/**
 * Does this login work? `unauthorized` is a clear no from the registry — the
 * caller refuses to save it. `unreachable` is "could not tell": saved, with a
 * warning, since a registry on a network the orchestrator cannot see may still
 * be reachable from the nodes. The message never contains the password.
 */
export async function testRegistryLogin(login: RegistryLogin, deps: RegistryDeps = {}): Promise<LoginTestResult> {
  const d = { fetch: deps.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init)), timeoutMs: deps.timeoutMs ?? DEFAULT_TIMEOUT_MS };
  const base = registryBaseUrl(login.host);
  let probe: Response;
  try {
    probe = await d.fetch(`${base}/v2/`, { signal: AbortSignal.timeout(d.timeoutMs) });
  } catch (err) {
    return { result: 'unreachable', message: `could not reach ${login.host}: ${reason(err)}` };
  }
  if (probe.ok) return { result: 'ok', message: 'the registry answers without a login, so it was not tested' };
  if (probe.status !== 401) return { result: 'unreachable', message: `${login.host} answered ${probe.status}; is it a container registry?` };

  const challenge = parseAuthChallenge(probe.headers.get('www-authenticate'));
  if (!challenge) return { result: 'unreachable', message: `${login.host} asks for a login in a way the panel does not know` };
  if (challenge.scheme === 'bearer') {
    const got = await bearerToken(challenge, login, null, d);
    return 'token' in got ? { result: 'ok', message: 'the registry accepted the login' } : got;
  }
  let r: Response;
  try {
    r = await d.fetch(`${base}/v2/`, { headers: { authorization: basic(login) }, signal: AbortSignal.timeout(d.timeoutMs) });
  } catch (err) {
    return { result: 'unreachable', message: `could not reach ${login.host}: ${reason(err)}` };
  }
  if (r.ok) return { result: 'ok', message: 'the registry accepted the login' };
  if (r.status === 401 || r.status === 403) return { result: 'unauthorized', message: 'the registry refused this username and password' };
  return { result: 'unreachable', message: `${login.host} answered ${r.status}` };
}
