import { describe, it, expect } from 'vitest';
import { randomBytes } from 'crypto';
import { parseSecretsKey, SecretBox, SecretBoxError, secretsKeyProblem, secretsKeyState } from './secretBox.js';

// Fake test keys only.
const KEY_A = Buffer.alloc(32, 1);
const KEY_B = Buffer.alloc(32, 2);

describe('parseSecretsKey', () => {
  it('reads 64 hex characters and base64 of 32 bytes', () => {
    expect(parseSecretsKey('01'.repeat(32))?.equals(KEY_A)).toBe(true);
    expect(parseSecretsKey(KEY_B.toString('base64'))?.equals(KEY_B)).toBe(true);
    expect(parseSecretsKey(`  ${KEY_B.toString('base64url')}  `)?.equals(KEY_B)).toBe(true);
  });

  it('refuses a passphrase, a short key and nothing at all', () => {
    expect(parseSecretsKey('correct horse battery staple, a long passphrase')).toBeNull();
    expect(parseSecretsKey('ab'.repeat(16))).toBeNull();
    expect(parseSecretsKey(randomBytes(16).toString('base64'))).toBeNull();
    expect(parseSecretsKey('')).toBeNull();
    expect(parseSecretsKey(undefined)).toBeNull();
  });
});

describe('SecretBox', () => {
  it('opens what it sealed, for the same associated data', () => {
    const box = new SecretBox(KEY_A);
    const sealed = box.seal('fake-registry-password', 'credential:1:registry');
    expect(sealed).not.toContain('fake-registry-password');
    expect(box.open(sealed, 'credential:1:registry')).toBe('fake-registry-password');
  });

  it('seals the same value differently every time', () => {
    const box = new SecretBox(KEY_A);
    expect(box.seal('x', 'a')).not.toBe(box.seal('x', 'a'));
  });

  it('does not open a value moved to another row or kind', () => {
    const box = new SecretBox(KEY_A);
    const sealed = box.seal('fake-secret', 'credential:1:registry');
    expect(() => box.open(sealed, 'credential:2:registry')).toThrow(SecretBoxError);
    expect(() => box.open(sealed, 'credential:1:git')).toThrow(SecretBoxError);
  });

  it('refuses a tampered value without echoing it', () => {
    const box = new SecretBox(KEY_A);
    const bytes = Buffer.from(box.seal('fake-secret', 'a'), 'base64');
    bytes[bytes.length - 1] ^= 1;
    try {
      box.open(bytes.toString('base64'), 'a');
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(SecretBoxError);
      expect(String(err)).not.toContain('fake-secret');
    }
    expect(() => box.open('not a sealed value', 'a')).toThrow(SecretBoxError);
  });

  it('rotates: the previous key still opens, and says the value needs sealing again', () => {
    const old = new SecretBox(KEY_A);
    const sealed = old.seal('fake-secret', 'a');
    const rotated = new SecretBox(KEY_B, [KEY_A]);
    expect(rotated.rotating).toBe(true);
    expect(rotated.open(sealed, 'a')).toBe('fake-secret');
    expect(rotated.needsRewrap(sealed)).toBe(true);
    const resealed = rotated.seal(rotated.open(sealed, 'a'), 'a');
    expect(rotated.needsRewrap(resealed)).toBe(false);
    // Once the old key is gone, only the resealed value opens.
    const after = new SecretBox(KEY_B);
    expect(after.open(resealed, 'a')).toBe('fake-secret');
    expect(() => after.open(sealed, 'a')).toThrow(/does not have/);
  });

  it('refuses a key that is not 32 bytes', () => {
    expect(() => new SecretBox(Buffer.alloc(16))).toThrow(SecretBoxError);
  });
});

describe('secretsKeyState', () => {
  it('is missing, invalid or ok, and says why the feature is off', () => {
    const missing = secretsKeyState({});
    expect(missing.state).toBe('missing');
    expect(secretsKeyProblem(missing)).toMatch(/SECRETS_KEY is not set/);

    const invalid = secretsKeyState({ SECRETS_KEY: 'hunter2' });
    expect(invalid).toEqual({ state: 'invalid', variable: 'SECRETS_KEY' });
    expect(secretsKeyProblem(invalid)).toMatch(/not a 32-byte key/);

    const ok = secretsKeyState({ SECRETS_KEY: KEY_A.toString('hex') });
    expect(ok.state).toBe('ok');
    expect(secretsKeyProblem(ok)).toBeNull();
  });

  it('uses a valid previous key and flags an invalid one', () => {
    const state = secretsKeyState({ SECRETS_KEY: KEY_B.toString('hex'), SECRETS_KEY_PREVIOUS: KEY_A.toString('hex') });
    expect(state.state === 'ok' && state.box.rotating).toBe(true);
    const bad = secretsKeyState({ SECRETS_KEY: KEY_B.toString('hex'), SECRETS_KEY_PREVIOUS: 'nope' });
    expect(bad.state === 'ok' && bad.previousInvalid).toBe(true);
  });
});
