import { describe, it, expect } from 'vitest';
import {
  clearDeviceCookie,
  deviceCookie,
  deviceExpiry,
  deviceIsCurrent,
  deviceLabel,
  generateDeviceSecret,
  hashDeviceSecret,
  readCookie,
  rememberDaysProblem,
  rememberDeviceDays,
} from './rememberDevice.js';

const DAY = 24 * 60 * 60 * 1000;

describe('remember this device', () => {
  it('lasts 7 days unless the installation shortens it — never longer', () => {
    expect(rememberDeviceDays({})).toBe(7);
    expect(rememberDeviceDays({ TOTP_REMEMBER_DAYS: '3' })).toBe(3);
    expect(rememberDeviceDays({ TOTP_REMEMBER_DAYS: '0' })).toBe(0);
    expect(rememberDeviceDays({ TOTP_REMEMBER_DAYS: '30' })).toBe(7);
    expect(rememberDeviceDays({ TOTP_REMEMBER_DAYS: 'a week' })).toBe(7);
    expect(rememberDeviceDays({ TOTP_REMEMBER_DAYS: '-1' })).toBe(7);
  });

  it('says when the setting is not what was meant', () => {
    expect(rememberDaysProblem({})).toBeNull();
    expect(rememberDaysProblem({ TOTP_REMEMBER_DAYS: '0' })).toBeNull();
    expect(rememberDaysProblem({ TOTP_REMEMBER_DAYS: '30' })).toMatch(/at most 7/);
    expect(rememberDaysProblem({ TOTP_REMEMBER_DAYS: 'a week' })).toMatch(/not a whole number/);
  });

  it('keeps only a digest, and a new secret each time', () => {
    const a = generateDeviceSecret();
    const b = generateDeviceSecret();
    expect(a.secret).not.toBe(b.secret);
    expect(a.hash).toBe(hashDeviceSecret(a.secret));
    expect(a.hash).not.toContain(a.secret);
    expect(Buffer.from(a.secret, 'base64url')).toHaveLength(32);
  });

  it('counts from when it was ticked, and a lower limit shortens devices already remembered', () => {
    const t = Date.parse('2026-12-07T10:00:00Z');
    const device = { createdAt: new Date(t).toISOString(), expiresAt: deviceExpiry(t, 7) };
    expect(deviceIsCurrent(device, t + 6 * DAY, 7)).toBe(true);
    expect(deviceIsCurrent(device, t + 7 * DAY, 7)).toBe(false);
    expect(deviceIsCurrent(device, t + 2 * DAY, 1)).toBe(false);
    expect(deviceIsCurrent(device, t + 1, 0)).toBe(false);
  });

  it('names the browser for the list', () => {
    expect(deviceLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0')).toBe('Firefox on Windows');
    expect(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1')).toBe('Safari on iOS');
    expect(deviceLabel('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0')).toBe('Edge on Linux');
    expect(deviceLabel(undefined)).toBeNull();
  });

  it('reads and writes the cookie', () => {
    expect(readCookie('a=1; nxi_device=abc-_; b=2', 'nxi_device')).toBe('abc-_');
    expect(readCookie('a=1', 'nxi_device')).toBeNull();
    expect(readCookie(undefined, 'nxi_device')).toBeNull();

    const set = deviceCookie('s3cret', 7 * 24 * 3600, true);
    expect(set).toContain('nxi_device=s3cret');
    expect(set).toContain('HttpOnly');
    expect(set).toContain('SameSite=Strict');
    expect(set).toContain('Max-Age=604800');
    expect(set).toContain('Secure');
    expect(deviceCookie('s', 60, false)).not.toContain('Secure');
    expect(clearDeviceCookie(false)).toContain('Max-Age=0');
  });
});
