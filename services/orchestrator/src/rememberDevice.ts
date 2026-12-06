import { createHash, randomBytes } from 'crypto';
import type { RememberedDeviceRecord } from './types.js';

// "Remember this device": a browser that has given the two-factor code may skip
// it for a while. Only the code — the password is asked every time — and only on
// the sign-in page: API tokens and SFTP never asked for the code in the first
// place.
//
// The browser holds a random secret in an httpOnly cookie, so no script on the
// page can read it; the server keeps its SHA-256 digest (256 random bits, as an
// API token, so a slow hash would only slow us down). Pure apart from the RNG.

/** The longest a device is remembered; an installation may only shorten it. */
export const REMEMBER_DEVICE_MAX_DAYS = 7;

/** The cookie that carries the browser's secret. */
export const DEVICE_COOKIE = 'nxi_device';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How many days a device is remembered here: `TOTP_REMEMBER_DAYS`, a whole
 * number from 0 (the box is not offered) to 7. Unset is 7; anything above 7 is 7
 * — the ceiling is the point — and anything unreadable is 7 too, with the System
 * page saying so.
 */
export function rememberDeviceDays(env: Record<string, string | undefined> = process.env): number {
  const raw = env.TOTP_REMEMBER_DAYS?.trim();
  if (!raw) return REMEMBER_DEVICE_MAX_DAYS;
  if (!/^\d+$/.test(raw)) return REMEMBER_DEVICE_MAX_DAYS;
  return Math.min(Number(raw), REMEMBER_DEVICE_MAX_DAYS);
}

/** Is `TOTP_REMEMBER_DAYS` set to something that is not a whole number 0–7? */
export function rememberDaysProblem(env: Record<string, string | undefined> = process.env): string | null {
  const raw = env.TOTP_REMEMBER_DAYS?.trim();
  if (!raw) return null;
  if (!/^\d+$/.test(raw)) return `TOTP_REMEMBER_DAYS is "${raw}", not a whole number of days; using ${REMEMBER_DEVICE_MAX_DAYS}`;
  if (Number(raw) > REMEMBER_DEVICE_MAX_DAYS) return `TOTP_REMEMBER_DAYS is ${raw}; a device is remembered at most ${REMEMBER_DEVICE_MAX_DAYS} days`;
  return null;
}

export function hashDeviceSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** A new device secret and the digest to store. The secret goes only into the cookie. */
export function generateDeviceSecret(): { secret: string; hash: string } {
  const secret = randomBytes(32).toString('base64url');
  return { secret, hash: hashDeviceSecret(secret) };
}

/**
 * Whether a remembered device still lets its browser skip the code: before its
 * own expiry **and** within the installation's current limit, measured from when
 * it was ticked — so lowering `TOTP_REMEMBER_DAYS` shortens the devices already
 * remembered, and 0 ends them all. Never renewed by use.
 */
export function deviceIsCurrent(device: Pick<RememberedDeviceRecord, 'createdAt' | 'expiresAt'>, now: number, days: number): boolean {
  if (days <= 0) return false;
  const createdAt = Date.parse(device.createdAt);
  const expiresAt = Date.parse(device.expiresAt);
  if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt)) return false;
  return now < expiresAt && now < createdAt + days * DAY_MS;
}

/** When a device ticked at `now` stops being remembered. */
export function deviceExpiry(now: number, days: number): string {
  return new Date(now + days * DAY_MS).toISOString();
}

/**
 * A recognisable name for the browser, from its user agent: "Firefox on
 * Windows". Only a label for the person's own list, never a check — a user agent
 * is whatever the browser says it is.
 */
export function deviceLabel(userAgent: string | undefined | null): string | null {
  if (!userAgent) return null;
  const ua = userAgent;
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\/|Opera/.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : null;
  const os = /Android/.test(ua)
    ? 'Android'
    : /iPhone|iPad|iPod/.test(ua)
      ? 'iOS'
      : /Windows/.test(ua)
        ? 'Windows'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'macOS'
          : /CrOS/.test(ua)
            ? 'ChromeOS'
            : /Linux/.test(ua)
              ? 'Linux'
              : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? ua.slice(0, 60);
}

/** One cookie's value from a `Cookie` header, or null. */
export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      const value = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(value);
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * The `Set-Cookie` value that stores a device secret. httpOnly (no script reads
 * it), SameSite=Strict (no other site sends it), Path=/ because the panel's own
 * path to the API differs per installation (`/api` behind the dashboard's nginx,
 * the gateway's, Vite's in development) and the cookie is only ever read at sign-in
 * and on the device list. `Secure` when the request came over HTTPS.
 */
export function deviceCookie(secret: string, maxAgeSeconds: number, secure: boolean): string {
  return [
    `${DEVICE_COOKIE}=${secret}`,
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    'HttpOnly',
    'SameSite=Strict',
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}

/** The `Set-Cookie` value that removes the device secret from the browser. */
export function clearDeviceCookie(secure: boolean): string {
  return deviceCookie('', 0, secure);
}
