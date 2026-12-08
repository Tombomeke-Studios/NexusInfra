import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';

// Secrets the panel has to give back later — a registry password it pulls with,
// later a Git token — stored encrypted, so a copied database holds no usable
// secret without the key, which lives in the environment and never in the
// database (`SECRETS_KEY`).
//
// AES-256-GCM. Every sealed value carries a format byte and the fingerprint of
// the key that sealed it, so a key can be rotated: the new key goes in
// `SECRETS_KEY`, the old one in `SECRETS_KEY_PREVIOUS`, and anything still
// sealed with the old one is opened with it and sealed again with the new one
// (`needsRewrap`). The caller passes associated data — which row and what for —
// so a sealed value copied into another row, or another kind of secret, does
// not open there.
//
// Layout (base64): [format u8 = 1][key fingerprint 4][iv 12][tag 16][ciphertext].
// Unlike the FinVault payload encryption in shared/events.ts, nothing outside
// this process reads it, so it is free to change behind a new format byte.

export const SECRETS_KEY_VAR = 'SECRETS_KEY';
export const SECRETS_KEY_PREVIOUS_VAR = 'SECRETS_KEY_PREVIOUS';

const FORMAT = 1;
const KEY_BYTES = 32;
const ID_BYTES = 4;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + ID_BYTES + IV_BYTES + TAG_BYTES;

/**
 * A 32-byte key from its written form: 64 hex characters, or base64 of 32
 * bytes (what `openssl rand -hex 32` and `openssl rand -base64 32` print).
 * Anything else is null — a passphrase is not a key, and stretching one here
 * would make a weak value look fine.
 */
export function parseSecretsKey(value: string | undefined | null): Buffer | null {
  const text = value?.trim();
  if (!text) return null;
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, 'hex');
  if (/^[A-Za-z0-9+/]{43}=?$/.test(text) || /^[A-Za-z0-9_-]{43}$/.test(text)) {
    const bytes = Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (bytes.length === KEY_BYTES) return bytes;
  }
  return null;
}

/** A key's fingerprint: which key sealed a value, without saying anything about the key. */
export function keyFingerprint(key: Buffer): Buffer {
  return createHash('sha256').update('nexusinfra.secretbox.key-id').update(key).digest().subarray(0, ID_BYTES);
}

export class SecretBoxError extends Error {}

export class SecretBox {
  private readonly current: { id: Buffer; key: Buffer };
  private readonly previous: { id: Buffer; key: Buffer }[];

  constructor(current: Buffer, previous: Buffer[] = []) {
    if (current.length !== KEY_BYTES) throw new SecretBoxError('a secrets key is 32 bytes');
    this.current = { id: keyFingerprint(current), key: current };
    this.previous = previous.filter((k) => k.length === KEY_BYTES && !k.equals(current)).map((key) => ({ id: keyFingerprint(key), key }));
  }

  /** Whether an older key is configured — i.e. a rotation may still have values to move. */
  get rotating(): boolean {
    return this.previous.length > 0;
  }

  seal(plaintext: string, aad: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.current.key, iv);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return Buffer.concat([Buffer.from([FORMAT]), this.current.id, iv, cipher.getAuthTag(), ciphertext]).toString('base64');
  }

  /**
   * The plaintext, or a `SecretBoxError` — a value sealed with a key this
   * process does not have, sealed for other associated data, or tampered with.
   * The error never contains any of the value.
   */
  open(sealed: string, aad: string): string {
    const bytes = Buffer.from(sealed, 'base64');
    if (bytes.length < HEADER_BYTES || bytes[0] !== FORMAT) throw new SecretBoxError('not a sealed secret');
    const id = bytes.subarray(1, 1 + ID_BYTES);
    const key = [this.current, ...this.previous].find((k) => k.id.equals(id));
    if (!key) throw new SecretBoxError('sealed with a key this installation does not have (SECRETS_KEY changed?)');
    const iv = bytes.subarray(1 + ID_BYTES, 1 + ID_BYTES + IV_BYTES);
    const tag = bytes.subarray(1 + ID_BYTES + IV_BYTES, HEADER_BYTES);
    try {
      const decipher = createDecipheriv('aes-256-gcm', key.key, iv);
      decipher.setAAD(Buffer.from(aad, 'utf8'));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(bytes.subarray(HEADER_BYTES)), decipher.final()]).toString('utf8');
    } catch {
      throw new SecretBoxError('the sealed secret does not open: it was changed, or belongs to another record');
    }
  }

  /** Whether a value was sealed with an older key and should be sealed again with the current one. */
  needsRewrap(sealed: string): boolean {
    const bytes = Buffer.from(sealed, 'base64');
    return bytes.length >= HEADER_BYTES && !bytes.subarray(1, 1 + ID_BYTES).equals(this.current.id);
  }
}

export type SecretsKeyState =
  | { state: 'missing' }
  | { state: 'invalid'; variable: string }
  | { state: 'ok'; box: SecretBox; previousInvalid: boolean };

/**
 * The installation's secret box from its environment, or why there is none.
 * Without a usable `SECRETS_KEY` the features that store secrets are off — never
 * on with a made-up key, which would be lost on the next restart along with
 * everything sealed with it.
 */
export function secretsKeyState(env: Record<string, string | undefined>): SecretsKeyState {
  if (!env[SECRETS_KEY_VAR]?.trim()) return { state: 'missing' };
  const current = parseSecretsKey(env[SECRETS_KEY_VAR]);
  if (!current) return { state: 'invalid', variable: SECRETS_KEY_VAR };
  const previousText = env[SECRETS_KEY_PREVIOUS_VAR]?.trim();
  const previous = previousText ? parseSecretsKey(previousText) : null;
  return { state: 'ok', box: new SecretBox(current, previous ? [previous] : []), previousInvalid: Boolean(previousText) && !previous };
}

/** Why secrets cannot be stored, in one sentence for the panel; null when they can. */
export function secretsKeyProblem(state: SecretsKeyState): string | null {
  if (state.state === 'missing') return 'SECRETS_KEY is not set, so the panel cannot store registry logins. Set it to 32 random bytes (openssl rand -hex 32) and restart the orchestrator.';
  if (state.state === 'invalid') return `${state.variable} is not a 32-byte key (64 hex characters or 44 base64 characters), so the panel cannot store registry logins.`;
  return null;
}
