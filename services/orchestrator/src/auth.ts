import { Router, type Request, type Response, type NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { canSelfRegister, displayNameProblem, isPlatformRole, isValidEmail, normalizeEmail, isTotpRequired, toPublicUser, type PlatformRole, type UserService } from './users.js';
import type { ApiTokenRecord, RememberedDeviceRecord, Repository, SessionRecord, UserRecord } from './types.js';
import {
  accountActionProblem,
  accountAllowances,
  activeRoleTable,
  canOnPlatform,
  createAccountProblem,
  holdsPlatformPermission,
  platformPermissionsOf,
  type PlatformPermission,
} from './platform.js';
import { createLoginLimiter, loginKeys, type LoginLimiter } from './loginLimiter.js';
import {
  formatScopes,
  generateApiToken,
  hashApiToken,
  isApiScope,
  isApiTokenSecret,
  isExpired,
  parseScopes,
  scopeAllowsMethod,
  type ApiScope,
} from './apiTokens.js';
import {
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  looksLikeRecoveryCode,
  otpauthUrl,
  verifyTotp,
} from './totp.js';
import {
  DEVICE_COOKIE,
  clearDeviceCookie,
  deviceCookie,
  deviceExpiry,
  deviceIsCurrent,
  deviceLabel,
  generateDeviceSecret,
  hashDeviceSecret,
  readCookie,
  rememberDeviceDays,
} from './rememberDevice.js';

// Authentication for the panel (#174).
//
// Identity is local: the Orchestrator holds the credential and signs the JWT.
// The AuthProvider seam below exists so the eventual FinVault-issued token (#17)
// can replace the local check without any caller changing — routes and
// middleware only ever see a Principal.
//
// Authorization is a separate concern and lives in access.ts (#175): a valid
// token says *who* you are, never *what you may do*.

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret';

/** What an authenticator app shows above the code. */
const TOTP_ISSUER = 'NexusInfra';
const TOKEN_TTL = '12h';
/**
 * A sign-in with "Keep me signed in" ticked. Fixed from the moment of signing in,
 * never renewed by use; ended early by everything that ends a session (sign out,
 * a password change, "sign out everywhere").
 */
const KEEP_SIGNED_IN_TTL = '7d';

/**
 * The `code` on a 401 that means "this sign-in is over" — expired, signed out
 * or never there. The panel sends the person to the login page on it, and only
 * on it: a wrong password on a form also answers 401, and that must not sign
 * anyone out. An API token's refusal does not carry it; a script has no login page.
 */
export const SESSION_EXPIRED = 'session_expired';

/** Who a request is running as. `platformRole` is panel-wide standing. */
export interface Principal {
  id: string;
  platformRole: PlatformRole;
  /**
   * Which session this request belongs to (#227).
   *
   * Optional only because a token minted before sessions existed has none; such a
   * token is rejected by `createRequireAuth`, which is the point — a session that
   * cannot be found is a login that can no longer be ended, and an unrevocable
   * token is exactly what this replaced.
   */
  sessionId?: string;
  /**
   * Set when the caller authenticated with an API token rather than a password
   * login (#228). Its presence is what tells the scope guard there is anything
   * to narrow: a person signing in has no scopes and is limited only by their
   * roles.
   */
  tokenId?: string;
  /** What this token may do, always a subset of what the account may do (#228). */
  scopes?: ApiScope[];
  /**
   * Whether the second factor was satisfied when this token was issued (#229).
   *
   * On the token rather than looked up, because it is a fact about *this login*,
   * not about the account: enrolling later must not retroactively bless a token
   * minted before the code was ever asked for. Enrolment issues a fresh one.
   */
  mfa?: boolean;
  /**
   * The person ticked "Keep me signed in": the token lasts `KEEP_SIGNED_IN_TTL`
   * instead of `TOKEN_TTL`. Carried on the token so a token issued again within
   * the same session (2FA enrolment) keeps the length that was chosen.
   */
  keepSignedIn?: boolean;
}

/** Pluggable credential check — LocalAuthProvider today, FinVault later (#17). */
export interface AuthProvider {
  login(identifier: string, password: string): Promise<Principal | null>;
}

export function createLocalAuthProvider(users: UserService): AuthProvider {
  return {
    async login(identifier, password) {
      const user = await users.authenticate(identifier, password);
      if (!user) return null;
      return { id: user.id, platformRole: roleOf(user) };
    },
  };
}

export function signToken(principal: Principal): string {
  return jwt.sign(
    {
      sub: principal.id,
      role: principal.platformRole,
      sid: principal.sessionId,
      mfa: principal.mfa === true,
      ...(principal.keepSignedIn ? { ksi: true } : {}),
    },
    JWT_SECRET,
    { expiresIn: principal.keepSignedIn ? KEEP_SIGNED_IN_TTL : TOKEN_TTL }
  );
}

/** Decode and validate a token into its Principal; throws when it isn't valid. */
export function verifyToken(token: string): Principal {
  const decoded = jwt.verify(token, JWT_SECRET) as { sub?: string; role?: string; sid?: string; mfa?: boolean; ksi?: boolean };
  if (!decoded.sub) throw new Error('token missing subject');
  return {
    id: decoded.sub,
    // Only a hint: `checkSessionToken` replaces it with the account's own role.
    platformRole: typeof decoded.role === 'string' ? decoded.role : 'user',
    sessionId: decoded.sid,
    mfa: decoded.mfa === true,
    ...(decoded.ksi === true ? { keepSignedIn: true } : {}),
  };
}

/** The request shape once `requireAuth` has run. */
export type AuthedRequest = Request & { principal?: Principal; userId?: string };

/**
 * Requires a valid Bearer token and attaches the caller.
 *
 * There is deliberately no anonymous fallback: before accounts existed an
 * unauthenticated request silently acted as a shared `dev-user`, which would now
 * mean acting as the owner of that user's servers.
 */
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : null;
  if (!token) {
    res.status(401).json({ error: 'missing bearer token', code: SESSION_EXPIRED });
    return;
  }
  try {
    const principal = verifyToken(token);
    const authed = req as AuthedRequest;
    authed.principal = principal;
    authed.userId = principal.id; // compatibility alias for existing handlers
    next();
  } catch {
    res.status(401).json({ error: 'invalid or expired token', code: SESSION_EXPIRED });
  }
}

/** How often a session's last-seen timestamp is written, to avoid a write per request. */
const TOUCH_INTERVAL_MS = 60_000;

export type SessionTokenCheck =
  | { ok: true; principal: Principal; session: SessionRecord }
  | { ok: false; reason: 'invalid' | 'ended' };

/**
 * A JWT that is validly signed **and** whose session still exists (#227) — the
 * one check every way in has to make. `invalid`: bad or expired signature, or a
 * token with no session (it could never be revoked). `ended`: signed out,
 * revoked, or the account's sessions were cleared.
 *
 * Shared by the HTTP middleware and the terminal's WebSocket handshake, which
 * used to check only the signature — so a signed-out session could still open
 * a root shell until its token expired.
 */
export async function checkSessionToken(repo: Pick<Repository, 'getSession' | 'getUser'>, token: string): Promise<SessionTokenCheck> {
  let principal: Principal;
  try {
    principal = verifyToken(token);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (!principal.sessionId) return { ok: false, reason: 'invalid' };
  const session = await repo.getSession(principal.sessionId);
  if (!session || session.userId !== principal.id) return { ok: false, reason: 'ended' };
  // The role comes from the account, never from the token: a token carries the
  // role it was signed with, and an administrator who was demoted must stop
  // administering on their next request, not when that token runs out.
  const account = await repo.getUser(principal.id);
  if (!account || account.disabledAt) return { ok: false, reason: 'ended' };
  return { ok: true, principal: { ...principal, platformRole: roleOf(account) }, session };
}

/**
 * An account's platform role, as stored. A role that no longer exists is kept
 * as it is and holds nothing (`canOnPlatform`) — never quietly read as `user`.
 */
export function roleOf(account: Pick<UserRecord, 'platformRole'>): PlatformRole {
  return account.platformRole;
}

/**
 * `requireAuth`, plus the check that makes a token revocable (#227).
 *
 * A valid signature is no longer enough: the session the token names has to still
 * exist. Without this a JWT stayed usable until it expired no matter what happened
 * to the account behind it — changing your password, or removing someone, did not
 * end their session, which made "log out everywhere" a claim the panel could not
 * honour.
 *
 * The cost is two database reads per authenticated request — the session and the
 * account, whose role is the one that counts. That is the price of the answer
 * being true, and both are lookups by primary key.
 */
export function createRequireAuth(deps: { repo: Repository }) {
  return async function requireAuthWithSession(req: Request, res: Response, next: NextFunction): Promise<void> {
    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : null;
    if (!token) {
      res.status(401).json({ error: 'missing bearer token', code: SESSION_EXPIRED });
      return;
    }

    // An API token is recognised by its prefix rather than by trying to verify it
    // as a JWT and treating the failure as a hint (#228).
    if (isApiTokenSecret(token)) {
      const principal = await authenticateApiToken(deps.repo, token);
      if (!principal) {
        res.status(401).json({ error: 'invalid or expired API token' });
        return;
      }
      const authed = req as AuthedRequest;
      authed.principal = principal;
      authed.userId = principal.id;
      next();
      return;
    }

    // A token with no session predates sessions, or was minted by something that
    // does not create them. Either way it cannot be revoked, so it is not honoured.
    const check = await checkSessionToken(deps.repo, token);
    if (!check.ok) {
      res.status(401).json({
        error: check.reason === 'ended' ? 'this session has ended; sign in again' : 'invalid or expired token',
        code: SESSION_EXPIRED,
      });
      return;
    }
    const { principal, session } = check;

    // Written at most once a minute: "last seen" only needs to be good enough to
    // recognise a session in a list, and a write per request is a real cost.
    const now = Date.now();
    if (now - new Date(session.lastSeenAt).getTime() > TOUCH_INTERVAL_MS) {
      await deps.repo.touchSession(session.id, new Date(now).toISOString());
    }

    const authed = req as AuthedRequest;
    authed.principal = principal;
    authed.userId = principal.id;
    next();
  };
}

/** How often a token's last-used timestamp is written, for the same reason as sessions. */
const TOKEN_TOUCH_INTERVAL_MS = 60_000;

/**
 * Resolve an API token into the account it belongs to (#228), or null.
 *
 * Looked up by digest, because the secret itself is never stored — a database
 * that leaks yields nothing that can be presented at the door.
 */
export async function authenticateApiToken(repo: Repository, secret: string): Promise<Principal | null> {
  const record = await repo.getApiTokenByHash(hashApiToken(secret));
  if (!record) return null;
  // An expiry makes a token die without anyone having to remember to delete it.
  if (isExpired(record.expiresAt)) return null;

  const user = await repo.getUser(record.userId);
  // The account is gone, so the token is too — the same rule that makes a session
  // stop working when its account does (#227). A disabled account's tokens rest
  // until it is enabled again.
  if (!user || user.disabledAt) return null;

  const now = Date.now();
  if (!record.lastUsedAt || now - new Date(record.lastUsedAt).getTime() > TOKEN_TOUCH_INTERVAL_MS) {
    await repo.touchApiToken(record.id, new Date(now).toISOString());
  }

  return {
    id: user.id,
    platformRole: roleOf(user),
    tokenId: record.id,
    scopes: parseScopes(record.scopes),
  };
}

/**
 * Hold API tokens to their scopes (#228). Mount once, after authentication.
 *
 * Scoping is by method, not by a table of paths: a path table is a second
 * description of the API that has to be kept in step with the first, and the day
 * it falls behind is the day a new route is unscoped — silently, and only for
 * the callers who use tokens. Every route is on one side of the safe/unsafe line
 * already, including the ones nobody has written yet.
 *
 * A person signing in with a password has no scopes and is unaffected.
 */
export function requireTokenScope(req: Request, res: Response, next: NextFunction): void {
  const { scopes } = principalOf(req);
  if (!scopes) {
    next();
    return;
  }
  if (!scopeAllowsMethod(scopes, req.method)) {
    res.status(403).json({ error: 'this API token is read-only; it needs the write scope' });
    return;
  }
  next();
}

/**
 * The routes an account that has not enrolled may still reach (#229).
 *
 * Enough to see who you are, enrol, and leave. Anything else would make the
 * requirement advisory.
 */
const ENROLMENT_PATHS = ['/me', '/me/totp', '/me/totp/verify', '/auth/logout'];

/**
 * When this installation requires a second factor, hold un-enrolled accounts to
 * enrolment and nothing else (#229).
 *
 * Refusing to *sign them in* would be worse: flipping `REQUIRE_TOTP` on would
 * lock out everyone who had not already enrolled, including the only
 * administrator, on a panel with no support desk. They get in, and the only door
 * open is the one that fixes it.
 *
 * API tokens pass: a token was created by someone who had already satisfied the
 * requirement, and blocking them would take CI down the moment the flag flips
 * without adding a factor anyone could supply.
 */
export function requireTotpEnrolment(req: Request, res: Response, next: NextFunction): void {
  if (!isTotpRequired()) return next();
  const principal = principalOf(req);
  if (principal.mfa === true || principal.tokenId) return next();
  if (ENROLMENT_PATHS.includes(req.path)) return next();

  res.status(403).json({
    error: 'this panel requires two-factor authentication; set it up on your account first',
    enrolmentRequired: true,
  });
}

/** The caller of an authenticated request. Throws if used before `requireAuth`. */
export function principalOf(req: Request): Principal {
  const principal = (req as AuthedRequest).principal;
  if (!principal) throw new Error('principalOf called on an unauthenticated request');
  return principal;
}

/**
 * Guards a route with a platform permission (`platform.ts`). The caller's role
 * must hold it, and an API token also needs the `admin` scope for the
 * permissions that administer the installation (#228).
 */
export function requirePlatformPermission(permission: PlatformPermission) {
  return function requirePlatform(req: Request, res: Response, next: NextFunction): void {
    const principal = principalOf(req);
    if (holdsPlatformPermission(principal, permission)) return next();
    if (canOnPlatform(principal.platformRole, permission)) {
      res.status(403).json({ error: 'this API token does not have the admin scope' });
      return;
    }
    res.status(403).json({ error: 'your account may not do this', permission });
  };
}

export interface AuthRouterDeps {
  users: UserService;
  /** Where sessions live, so a token can be revoked (#227). */
  repo: Repository;
  provider?: AuthProvider;
  /** Overrides the edition-derived signup policy; for tests. */
  allowSelfRegistration?: boolean;
  /** Injected so tests drive the clock; one is created per router otherwise (#225). */
  loginLimiter?: LoginLimiter;
  /** Called after a self-registration succeeds — mails the confirmation link (#367). */
  onRegistered?: (user: UserRecord) => void;
}

/**
 * The remembered device this request's cookie names, when it belongs to `userId`
 * and still counts (`deviceIsCurrent`). One that has run out is deleted on sight.
 */
async function rememberedDeviceOf(
  repo: Repository,
  req: Request,
  userId: string,
  now: number
): Promise<RememberedDeviceRecord | null> {
  const secret = readCookie(req.headers.cookie, DEVICE_COOKIE);
  if (!secret) return null;
  const device = await repo.getRememberedDeviceByHash(hashDeviceSecret(secret));
  if (!device || device.userId !== userId) return null;
  if (!deviceIsCurrent(device, now, rememberDeviceDays())) {
    await repo.deleteRememberedDevice(device.id);
    return null;
  }
  return device;
}

/** A device as its owner may see it: never the digest. */
function toPublicDevice(device: RememberedDeviceRecord, current: boolean) {
  return {
    id: device.id,
    label: device.label,
    createdAt: device.createdAt,
    expiresAt: device.expiresAt,
    lastUsedAt: device.lastUsedAt,
    current,
  };
}

/** Public auth routes (login, registration). Mount before `requireAuth`. */
export function createAuthRouter(deps: AuthRouterDeps): Router {
  const { users, repo } = deps;
  const provider = deps.provider ?? createLocalAuthProvider(users);
  const selfRegistration = deps.allowSelfRegistration ?? canSelfRegister();
  const limiter = deps.loginLimiter ?? createLoginLimiter();
  const router = Router();

  router.post('/auth/login', async (req: Request, res: Response) => {
    const { username, email, password } = req.body ?? {};
    const identifier = typeof email === 'string' && email ? email : username;
    if (typeof identifier !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'email and password are required' });
    }

    // Measured per address and per account (#225): the first stops one machine
    // walking a password list, the second stops a botnet spreading the same list
    // across many addresses. Neither alone is enough.
    const keys = loginKeys(req.ip, identifier);
    const verdict = limiter.check(keys);
    if (!verdict.allowed) {
      // Deliberately the same body as a wrong password. A distinct "locked"
      // response would confirm the account exists and is worth attacking, which
      // is exactly what the identical 401 below is there to prevent — and it
      // would report on an account the caller may have no relationship with.
      res.setHeader('Retry-After', String(Math.ceil(verdict.retryAfterMs / 1000)));
      return res.status(401).json({ error: 'invalid credentials' });
    }

    const principal = await provider.login(identifier, password);
    // One message for both "no such account" and "wrong password", so the
    // response can't be used to enumerate which emails exist.
    if (!principal) {
      limiter.fail(keys);
      return res.status(401).json({ error: 'invalid credentials' });
    }

    // Second factor (#229), checked before the password is forgiven: a wrong or
    // missing code is still a failed attempt as far as the limiter is concerned,
    // or the code field would be an unlimited guessing surface.
    const account = await repo.getUser(principal.id);
    // Locked out by an administrator. Said only to someone who has the
    // password, who needs to know whom to ask; nothing is held against them.
    if (account?.disabledAt) {
      limiter.succeed(keys);
      return res.status(403).json({ error: 'this account is disabled; ask an administrator', disabled: true });
    }
    let mfa = false;
    const now = Date.now();
    // How long "Remember this device" lasts here; 0 means the box is not offered.
    const rememberDays = rememberDeviceDays();
    if (account?.totpEnabledAt && account.totpSecret) {
      const code = typeof req.body?.code === 'string' ? req.body.code : '';
      // A browser that gave a code earlier and ticked "Remember this device"
      // skips the code — never the password, which was checked above.
      const device = code ? null : await rememberedDeviceOf(repo, req, account.id, now);
      if (device) {
        await repo.touchRememberedDevice(device.id, new Date(now).toISOString());
        mfa = true;
      } else if (!code) {
        limiter.fail(keys);
        // This does reveal that the password was right, which is unavoidable:
        // the person has to be told to reach for their phone. It is only ever
        // returned to someone who already holds the password.
        return res.status(401).json({ error: 'a two-factor code is required', totpRequired: true, rememberDays });
      } else {
        const recovery = looksLikeRecoveryCode(code);
        const accepted = recovery
          ? await repo.consumeRecoveryCode(account.id, hashRecoveryCode(code))
          : verifyTotp(account.totpSecret, code, now);
        if (!accepted) {
          limiter.fail(keys);
          return res.status(401).json({ error: 'that two-factor code is not valid', totpRequired: true, rememberDays });
        }
        mfa = true;
        if (recovery) {
          // A recovery code is what you use when the phone is gone — and maybe
          // in someone else's hands with a browser that remembers it. Every
          // remembered device is forgotten, and this one is not remembered.
          await repo.deleteRememberedDevicesForUser(account.id);
          res.setHeader('Set-Cookie', clearDeviceCookie(req.secure));
        } else if (req.body?.rememberDevice === true && rememberDays > 0) {
          const { secret, hash } = generateDeviceSecret();
          await repo.createRememberedDevice({
            userId: account.id,
            secretHash: hash,
            label: deviceLabel(req.headers['user-agent']),
            expiresAt: deviceExpiry(now, rememberDays),
          });
          res.setHeader('Set-Cookie', deviceCookie(secret, rememberDays * 24 * 60 * 60, req.secure));
        }
      }
    }

    // A correct password means this was never an attack, so nothing is held
    // against the address or the account.
    limiter.succeed(keys);

    // Every login is a session, so it can be ended later without waiting for the
    // token to expire (#227).
    const session = await repo.createSession({
      userId: principal.id,
      userAgent: req.headers['user-agent'] ?? null,
      ipAddress: req.ip ?? null,
    });
    return res.json({
      token: signToken({ ...principal, sessionId: session.id, mfa, keepSignedIn: req.body?.keepSignedIn === true }),
      // The panel needs to know to send the person to enrolment before anything
      // else will answer (#229).
      ...(isTotpRequired() && !mfa ? { mustEnrolTotp: true } : {}),
    });
  });

  router.post('/auth/register', async (req: Request, res: Response) => {
    if (!selfRegistration) {
      return res.status(403).json({ error: 'self-registration is disabled; ask an administrator for an account' });
    }
    // The other unauthenticated write. Limited per address only — there is no
    // account to key on yet, and keying on the submitted email would let anyone
    // lock a stranger out of registering theirs.
    const ipKeys = loginKeys(req.ip, undefined);
    if (!limiter.check(ipKeys).allowed) {
      return res.status(429).json({ error: 'too many attempts; try again later' });
    }
    const { email, password, displayName } = req.body ?? {};
    const result = await users.register({ email: String(email ?? ''), password: String(password ?? ''), displayName });
    if (!result.ok) {
      limiter.fail(ipKeys);
      return res.status(result.status).json({ error: result.error });
    }
    deps.onRegistered?.(result.user);
    const session = await repo.createSession({
      userId: result.user.id,
      userAgent: req.headers['user-agent'] ?? null,
      ipAddress: req.ip ?? null,
    });
    return res.status(201).json({
      token: signToken({ id: result.user.id, platformRole: result.user.platformRole, sessionId: session.id }),
      user: toPublicUser(result.user),
    });
  });

  return router;
}

const MAX_GROUP_ORDER = 500;

/** A box order as sent: distinct short strings, at most 500 of them. */
export function parseGroupOrder(value: unknown): { order: string[] } | { error: string } {
  if (!Array.isArray(value) || !value.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 64)) {
    return { error: 'order must be a list of group ids and "unassigned"' };
  }
  if (value.length > MAX_GROUP_ORDER) return { error: `order holds at most ${MAX_GROUP_ORDER} entries` };
  return { order: [...new Set(value as string[])] };
}

/** Authenticated routes about the caller themselves. Mount after `requireAuth`. */
export function createAccountRouter(deps: { users: UserService; repo: Repository }): Router {
  const { users, repo } = deps;
  const router = Router();

  router.get('/me', async (req: Request, res: Response) => {
    const user = await repo.getUser(principalOf(req).id);
    if (!user) return res.status(404).json({ error: 'user not found' });
    // What this account may do to the panel, so the dashboard shows only what
    // will work — and never keeps its own copy of the matrix.
    const roles = activeRoleTable();
    const permissions = platformPermissionsOf(roleOf(user), roles);
    return res.json({
      ...toPublicUser(user),
      // The role's name, so the Account page can say it without the role list.
      platformRoleName: roles.get(user.platformRole)?.name ?? user.platformRole,
      permissions,
      // The order of the boxes on the Servers page — the person's own, so only here.
      groupOrder: user.groupOrder ?? [],
      // The roles this account may create others with, and the one new
      // accounts get (what the form starts on), for the Accounts page.
      ...(permissions.includes('accounts.manage')
        ? { creatableRoles: [...roles.keys()].filter((r) => !createAccountProblem(user, r, roles)), defaultRole: roles.defaultRole }
        : {}),
    });
  });

  /**
   * The order of the boxes on the Servers page: group ids and `unassigned`,
   * saved on the account so it follows the person to any browser. Ids are not
   * checked against the groups — a deleted group's id is simply never shown.
   */
  router.put('/me/group-order', async (req: Request, res: Response) => {
    const order = parseGroupOrder(req.body?.order);
    if ('error' in order) return res.status(400).json({ error: order.error });
    const user = await repo.updateUser(principalOf(req).id, { groupOrder: order.order });
    if (!user) return res.status(404).json({ error: 'user not found' });
    return res.json({ groupOrder: user.groupOrder ?? [] });
  });

  router.post('/me/password', async (req: Request, res: Response) => {
    const { currentPassword, newPassword } = req.body ?? {};
    const principal = principalOf(req);
    const result = await users.changePassword(principal.id, String(currentPassword ?? ''), String(newPassword ?? ''));
    if (!result.ok) return res.status(result.status).json({ error: result.error });

    // Changing a password is how you respond to a suspicion that someone else has
    // it, so every other session ends. The one doing the changing stays signed in
    // — being logged out of the page you just used is a punishment for doing the
    // right thing.
    await repo.deleteSessionsForUser(principal.id, principal.sessionId);
    // The same suspicion covers a browser that remembers the second factor.
    await repo.deleteRememberedDevicesForUser(principal.id);
    return res.status(204).end();
  });

  // ── Sessions (#227) ────────────────────────────────────────────────────────

  /** Where you are signed in. Never another account's — this is about yourself. */
  router.get('/me/sessions', async (req: Request, res: Response) => {
    const principal = principalOf(req);
    const sessions = await repo.listSessions(principal.id);
    res.json(sessions.map((s) => ({ ...s, current: s.id === principal.sessionId })));
  });

  /** End this session. The token stops working immediately, not at expiry. */
  router.post('/auth/logout', async (req: Request, res: Response) => {
    const principal = principalOf(req);
    if (principal.sessionId) await repo.deleteSession(principal.sessionId);
    res.status(204).end();
  });

  /** End one other session — the "that wasn't me" button. */
  router.delete('/me/sessions/:id', async (req: Request, res: Response) => {
    const principal = principalOf(req);
    const session = await repo.getSession(req.params.id);
    // A session that isn't yours answers 404 rather than 403, so session ids
    // cannot be probed for existence — the same rule as servers (#175).
    if (!session || session.userId !== principal.id) return res.status(404).json({ error: 'session not found' });
    await repo.deleteSession(session.id);
    return res.status(204).end();
  });

  /**
   * End every other session, keeping this one — and forget every remembered
   * device, this browser's included: "sign out everywhere" means the code is
   * asked again everywhere.
   */
  router.delete('/me/sessions', async (req: Request, res: Response) => {
    const principal = principalOf(req);
    await repo.deleteSessionsForUser(principal.id, principal.sessionId);
    await repo.deleteRememberedDevicesForUser(principal.id);
    res.setHeader('Set-Cookie', clearDeviceCookie(req.secure));
    res.status(204).end();
  });

  // ── Remembered devices — browsers that may skip the 2FA code a while ──────

  /** Yours, still current, with the one this browser holds marked. */
  router.get('/me/devices', async (req: Request, res: Response) => {
    const principal = principalOf(req);
    const now = Date.now();
    const days = rememberDeviceDays();
    const secret = readCookie(req.headers.cookie, DEVICE_COOKIE);
    const here = secret ? hashDeviceSecret(secret) : null;
    const devices = await repo.listRememberedDevices(principal.id);
    const current: RememberedDeviceRecord[] = [];
    for (const device of devices) {
      if (deviceIsCurrent(device, now, days)) current.push(device);
      else await repo.deleteRememberedDevice(device.id);
    }
    res.json(current.map((d) => toPublicDevice(d, d.secretHash === here)));
  });

  /** Forget one: that browser is asked for the code at its next sign-in. */
  router.delete('/me/devices/:id', async (req: Request, res: Response) => {
    const principal = principalOf(req);
    const device = await repo.getRememberedDevice(req.params.id);
    // Not yours answers 404, as sessions and tokens do.
    if (!device || device.userId !== principal.id) return res.status(404).json({ error: 'device not found' });
    await repo.deleteRememberedDevice(device.id);
    return res.status(204).end();
  });

  /** Forget them all. */
  router.delete('/me/devices', async (req: Request, res: Response) => {
    const principal = principalOf(req);
    await repo.deleteRememberedDevicesForUser(principal.id);
    res.setHeader('Set-Cookie', clearDeviceCookie(req.secure));
    res.status(204).end();
  });

  // ── Two-factor authentication (#229) ───────────────────────────────────────

  /**
   * Begin enrolment: mint a secret and hand back what an authenticator app needs.
   *
   * Nothing is enforced yet — the secret is stored but not enabled, so an
   * abandoned enrolment leaves the account exactly as it was rather than locking
   * it behind a code nobody ever scanned.
   */
  router.post('/me/totp', async (req: Request, res: Response) => {
    const principal = principalOf(req);
    if (principal.tokenId) {
      return res.status(403).json({ error: 'an API token cannot change how you sign in; sign in to do this' });
    }
    const user = await repo.getUser(principal.id);
    if (!user) return res.status(404).json({ error: 'user not found' });
    if (user.totpEnabledAt) return res.status(409).json({ error: 'two-factor authentication is already on' });

    const secret = generateTotpSecret();
    await repo.setUserTotp(user.id, { secret, enabledAt: null });
    return res.status(201).json({ secret, otpauthUrl: otpauthUrl({ issuer: TOTP_ISSUER, account: user.email, secret }) });
  });

  /**
   * Finish enrolment by proving a code can be produced from the secret.
   *
   * Returns the recovery codes, once. They are the answer to a lost phone, and
   * on a self-hosted panel there is no support desk and possibly no second
   * administrator — without them, enabling this is a way to lose your own
   * machines. A fresh token comes back too, since the one making this request
   * was minted before the factor existed.
   */
  router.post('/me/totp/verify', async (req: Request, res: Response) => {
    const principal = principalOf(req);
    if (principal.tokenId) {
      return res.status(403).json({ error: 'an API token cannot change how you sign in; sign in to do this' });
    }
    const user = await repo.getUser(principal.id);
    if (!user?.totpSecret) return res.status(409).json({ error: 'start enrolment first' });
    if (user.totpEnabledAt) return res.status(409).json({ error: 'two-factor authentication is already on' });

    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    if (!verifyTotp(user.totpSecret, code, Date.now())) {
      return res.status(400).json({ error: 'that code is not valid — check your device’s clock and try the next one' });
    }

    await repo.setUserTotp(user.id, { secret: user.totpSecret, enabledAt: new Date().toISOString() });
    const recoveryCodes = generateRecoveryCodes();
    await repo.replaceRecoveryCodes(user.id, recoveryCodes.map(hashRecoveryCode));

    return res.status(201).json({
      recoveryCodes,
      token: signToken({
        id: user.id,
        platformRole: principal.platformRole,
        sessionId: principal.sessionId,
        mfa: true,
        keepSignedIn: principal.keepSignedIn,
      }),
    });
  });

  /**
   * Turn it off, or mint new recovery codes — both require the password.
   *
   * A session is a thing someone else may be holding; the password is the thing
   * that says it is you. Removing a second factor with a stolen session would
   * make the factor decorative.
   */
  router.delete('/me/totp', async (req: Request, res: Response) => {
    const principal = principalOf(req);
    if (principal.tokenId) {
      return res.status(403).json({ error: 'an API token cannot change how you sign in; sign in to do this' });
    }
    const user = await repo.getUser(principal.id);
    if (!user) return res.status(404).json({ error: 'user not found' });
    if (!(await users.confirmPassword(user.id, String(req.body?.password ?? '')))) {
      return res.status(401).json({ error: 'that is not your password' });
    }
    if (isTotpRequired()) {
      return res.status(409).json({ error: 'this panel requires two-factor authentication; it cannot be turned off' });
    }

    await repo.setUserTotp(user.id, { secret: null, enabledAt: null });
    await repo.replaceRecoveryCodes(user.id, []);
    // Nothing to skip any more, and a later enrolment must not inherit them.
    await repo.deleteRememberedDevicesForUser(user.id);
    res.setHeader('Set-Cookie', clearDeviceCookie(req.secure));
    return res.status(204).end();
  });

  /** How many recovery codes are left, so someone can be told before they run out. */
  router.get('/me/totp', async (req: Request, res: Response) => {
    const principal = principalOf(req);
    const user = await repo.getUser(principal.id);
    if (!user) return res.status(404).json({ error: 'user not found' });
    return res.json({
      enabled: Boolean(user.totpEnabledAt),
      enabledAt: user.totpEnabledAt ?? null,
      recoveryCodesRemaining: user.totpEnabledAt ? await repo.countRecoveryCodes(user.id) : 0,
    });
  });

  // ── API tokens (#228) ──────────────────────────────────────────────────────

  /**
   * Your tokens. The digest never leaves the server — a list that returned it
   * would make every one of these rows a credential again.
   */
  router.get('/me/tokens', async (req: Request, res: Response) => {
    const principal = principalOf(req);
    res.json((await repo.listApiTokens(principal.id)).map(toPublicToken));
  });

  /**
   * Mint one. The secret is in this response and nowhere else, ever again.
   *
   * Only a password login may do this. A token that can mint tokens is a token
   * that cannot really be revoked: withdraw it and its offspring keep working,
   * which is the opposite of the property this feature exists to provide.
   */
  router.post('/me/tokens', async (req: Request, res: Response) => {
    const principal = principalOf(req);
    if (principal.tokenId) {
      return res.status(403).json({ error: 'an API token cannot create API tokens; sign in to do this' });
    }

    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name) return res.status(400).json({ error: 'a name is required — it is how you recognise this token later' });

    const requested: unknown = req.body?.scopes ?? [];
    if (!Array.isArray(requested) || !requested.every(isApiScope)) {
      return res.status(400).json({ error: 'scopes must be an array of "write" and/or "admin"' });
    }

    const expiresAt = req.body?.expiresAt;
    if (expiresAt !== undefined && expiresAt !== null) {
      if (typeof expiresAt !== 'string' || Number.isNaN(Date.parse(expiresAt))) {
        return res.status(400).json({ error: 'expiresAt must be an ISO timestamp or null' });
      }
      if (isExpired(expiresAt)) return res.status(400).json({ error: 'expiresAt is already in the past' });
    }

    const { secret, hash } = generateApiToken();
    const record = await repo.createApiToken({
      userId: principal.id,
      name,
      tokenHash: hash,
      scopes: formatScopes(requested as ApiScope[]),
      expiresAt: typeof expiresAt === 'string' ? expiresAt : null,
    });
    return res.status(201).json({ ...toPublicToken(record), secret });
  });

  /** Revoke one. Effective on the very next request, like ending a session. */
  router.delete('/me/tokens/:id', async (req: Request, res: Response) => {
    const principal = principalOf(req);
    const token = await repo.getApiToken(req.params.id);
    // Somebody else's token answers 404 rather than 403, so ids cannot be probed
    // — the same rule as sessions and servers.
    if (!token || token.userId !== principal.id) return res.status(404).json({ error: 'token not found' });
    await repo.deleteApiToken(token.id);
    return res.status(204).end();
  });

  return router;
}

/** A token as it may be shown: everything except the thing that authenticates. */
function toPublicToken(token: ApiTokenRecord) {
  return {
    id: token.id,
    name: token.name,
    scopes: parseScopes(token.scopes),
    createdAt: token.createdAt,
    lastUsedAt: token.lastUsedAt,
    expiresAt: token.expiresAt,
  };
}

/** How many owner accounts exist — the last one may never step down or go. */
async function countOwners(repo: Repository): Promise<number> {
  return (await repo.listUsers()).filter((u) => u.platformRole === 'owner').length;
}

/**
 * Account administration. This is how accounts come into being in the community
 * edition, where self-registration is closed — and how anyone is looked up by
 * email when sharing a server (#176) or adding a team member (#177).
 */
export function createUserAdminRouter(deps: { users: UserService; repo: Repository }): Router {
  const { users, repo } = deps;
  const router = Router();

  /**
   * Every account, each with what the caller may do to it (`allowed`) and the
   * roles they may give it (`assignableRoles`) — the rank rules, answered here
   * so the Accounts page never keeps its own copy of them.
   */
  router.get('/users', requirePlatformPermission('accounts.view'), async (req: Request, res: Response) => {
    const actor = principalOf(req);
    const all = await repo.listUsers();
    const owners = all.filter((u) => u.platformRole === 'owner').length;
    const table = activeRoleTable();
    const manages = holdsPlatformPermission(actor, 'accounts.manage', table);
    const setsRoles = holdsPlatformPermission(actor, 'accounts.roles', table);
    res.json(
      all.map((u) => {
        const { actions, roles } = accountAllowances(actor, u, owners, [...table.keys()], table);
        return {
          ...toPublicUser(u),
          allowed: manages ? actions.filter((a) => a !== 'role' || setsRoles) : [],
          assignableRoles: manages && setsRoles ? roles : [],
        };
      })
    );
  });

  router.post('/users', requirePlatformPermission('accounts.manage'), async (req: Request, res: Response) => {
    const { email, password, displayName, platformRole } = req.body ?? {};
    if (platformRole !== undefined && !isPlatformRole(platformRole)) {
      return res.status(400).json({ error: 'platformRole must name an existing role' });
    }
    // No role named: the one every new account gets, held to the same rules as one named.
    const role: string = platformRole ?? activeRoleTable().defaultRole;
    const refused = createAccountProblem(principalOf(req), role);
    if (refused) return res.status(403).json({ error: refused });
    // An administrator vouches for the address they type (#367).
    const result = await users.register({ email: String(email ?? ''), password: String(password ?? ''), displayName, platformRole: role, verified: true });
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    return res.status(201).json(toPublicUser(result.user));
  });

  /**
   * Change an account's role, name, address or whether it is disabled — each field optional, each held
   * to the rank rules. A role change applies on that account's next request
   * (the role is read live); the address moves its shares and email
   * notifications with it.
   */
  router.patch('/users/:id', requirePlatformPermission('accounts.manage'), async (req: Request, res: Response) => {
    const actor = principalOf(req);
    const target = await repo.getUser(req.params.id);
    if (!target) return res.status(404).json({ error: 'account not found' });
    const body = (req.body ?? {}) as { platformRole?: unknown; displayName?: unknown; email?: unknown; disabled?: unknown };
    const ownerCount = await countOwners(repo);

    const role = body.platformRole !== undefined && body.platformRole !== target.platformRole ? body.platformRole : undefined;
    if (role !== undefined) {
      if (!isPlatformRole(role)) return res.status(400).json({ error: 'platformRole must name an existing role' });
      if (!holdsPlatformPermission(actor, 'accounts.roles')) return res.status(403).json({ error: 'your account may not change roles', permission: 'accounts.roles' });
      const refused = accountActionProblem({ actor, target, action: 'role', newRole: role, ownerCount });
      if (refused) return res.status(403).json({ error: refused });
      // A role that cannot own servers (an observer) is not given to an account
      // that owns some: they would be held by someone who may not have them.
      if (!canOnPlatform(role, 'servers.create')) {
        const owned = (await repo.accountHoldings(target.id)).serverIds.length;
        if (owned) return res.status(409).json({ error: `this account owns ${owned} server${owned === 1 ? '' : 's'}; transfer them first`, servers: owned });
      }
    }

    const name = body.displayName !== undefined ? body.displayName : undefined;
    const email = typeof body.email === 'string' ? normalizeEmail(body.email) : body.email;
    const newEmail = email !== undefined && email !== target.email ? email : undefined;
    if (name !== undefined || newEmail !== undefined) {
      const refused = accountActionProblem({ actor, target, action: 'edit', ownerCount });
      if (refused) return res.status(403).json({ error: refused });
    }
    if (name !== undefined) {
      const problem = displayNameProblem(name);
      if (problem) return res.status(400).json({ error: problem });
    }
    // Disable or enable: locked out of signing in, API tokens and SFTP, while
    // its servers keep running. Enabling restores all of it.
    let disable: boolean | undefined;
    if (body.disabled !== undefined) {
      if (typeof body.disabled !== 'boolean') return res.status(400).json({ error: 'disabled must be true or false' });
      if (body.disabled !== Boolean(target.disabledAt)) {
        const refused = accountActionProblem({ actor, target, action: 'disable', ownerCount });
        if (refused) return res.status(403).json({ error: refused });
        disable = body.disabled;
      }
    }
    if (newEmail !== undefined) {
      if (typeof newEmail !== 'string' || !isValidEmail(newEmail)) return res.status(400).json({ error: 'a valid email is required' });
      if (await repo.getUserByEmail(newEmail)) return res.status(409).json({ error: 'an account with that email already exists' });
    }

    if (role !== undefined || name !== undefined || disable !== undefined) {
      await repo.updateUser(target.id, {
        ...(role !== undefined ? { platformRole: role } : {}),
        ...(name !== undefined ? { displayName: (name as string).trim() } : {}),
        ...(disable !== undefined ? { disabledAt: disable ? new Date().toISOString() : null } : {}),
      });
    }
    // Every session ends at once: a disabled account is out now, not when its
    // tokens expire. (They would be refused anyway; this also empties the list.)
    if (disable === true) await repo.deleteSessionsForUser(target.id);
    if (newEmail !== undefined) await repo.changeUserEmail(target.id, newEmail as string);
    // A webhook made while the account could reach private addresses keeps
    // that only while it still may.
    if (role !== undefined && !canOnPlatform(role, 'notify.privateWebhooks')) await repo.restrictUserWebhooks(target.id);

    const updated = await repo.getUser(target.id);
    return res.json(toPublicUser(updated!));
  });

  /**
   * Delete an account. Its servers and the teams it owns go to `newOwnerId`,
   * which is required when it owns any (`409` names how many) — a server
   * without an owner is the orphan #230 was about, and nothing here deletes a
   * server by accident. Everything that was only the account's goes with it.
   */
  router.delete('/users/:id', requirePlatformPermission('accounts.manage'), async (req: Request, res: Response) => {
    const actor = principalOf(req);
    const target = await repo.getUser(req.params.id);
    if (!target) return res.status(404).json({ error: 'account not found' });
    const refused = accountActionProblem({ actor, target, action: 'delete', ownerCount: await countOwners(repo) });
    if (refused) return res.status(403).json({ error: refused });

    const held = await repo.accountHoldings(target.id);
    const heirId = typeof req.body?.newOwnerId === 'string' && req.body.newOwnerId ? req.body.newOwnerId : null;
    let heir: UserRecord | null = null;
    if (held.serverIds.length || held.teamIds.length) {
      if (!heirId) {
        return res.status(409).json({
          error: 'this account owns servers or teams; choose who gets them',
          servers: held.serverIds.length,
          teams: held.teamIds.length,
        });
      }
      heir = await repo.getUser(heirId);
      if (!heir || heir.id === target.id) return res.status(400).json({ error: 'choose another existing account to get them' });
      if (!canOnPlatform(roleOf(heir), 'servers.create')) return res.status(400).json({ error: 'that account cannot own servers' });
    }

    const moved = await repo.deleteUser(target.id, heir?.id ?? null);
    if (!moved) return res.status(404).json({ error: 'account not found' });
    for (const id of moved.serverIds) {
      await repo.appendDeploymentEvent(id, 'ownership-transferred', `owner ${target.email} was deleted; ${heir!.email} owns it now`);
    }
    return res.json({ serversMoved: moved.serverIds.length, teamsMoved: moved.teamIds.length });
  });

  /**
   * Reset somebody's password (#226).
   *
   * The community edition's answer to a forgotten password: there is no mail
   * server to assume, and accounts are created by an administrator anyway, so the
   * administrator sets a new one and tells the person.
   *
   * Two rules make this safe to hand to an `admin` rather than only an `owner`:
   *
   * - Rank (`accountActionProblem`): an admin resets users only, an owner also
   *   admins, and an owner's password is reset by nobody but that owner — or
   *   any administrator they appointed could lock them out.
   * - Every session belonging to that account ends (#227). A reset is what you do
   *   when you think somebody else is in the account — leaving their existing
   *   token working would defeat the entire exercise.
   */
  router.post('/users/:id/password', requirePlatformPermission('accounts.manage'), async (req: Request, res: Response) => {
    const actor = principalOf(req);
    const target = await repo.getUser(req.params.id);
    if (!target) return res.status(404).json({ error: 'account not found' });

    const refused = accountActionProblem({ actor, target, action: 'password', ownerCount: await countOwners(repo) });
    if (refused) return res.status(403).json({ error: refused });

    const result = await users.resetPassword(target.id, String((req.body ?? {}).newPassword ?? ''));
    if (!result.ok) return res.status(result.status).json({ error: result.error });

    await repo.deleteSessionsForUser(target.id);
    await repo.deleteRememberedDevicesForUser(target.id);
    return res.status(204).end();
  });

  return router;
}
