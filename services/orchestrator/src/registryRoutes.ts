import { randomUUID } from 'crypto';
import { Router, type Request, type Response } from 'express';
import { principalOf, requirePlatformPermission } from './auth.js';
import { holdsPlatformPermission } from './platform.js';
import { credentialAad, credentialFits, parseCredentialInput, pickableCredential, publicCredential } from './credentials.js';
import { registryTags, testRegistryLogin, type LoginTestResult, type RegistryLogin, type RegistryTagsAnswer } from './registryAuth.js';
import { SecretBoxError, type SecretBox } from './secretBox.js';
import type { CredentialRecord, Repository } from './types.js';

// The panel's private registry logins (`/registries`), community edition only.
//
// Panel-wide and kept by administrators: `registries.manage` adds, tests,
// changes and removes them; `registries.use` may list them to attach one to a
// server, and sees only the label and host. The password or token is
// write-only — no answer ever carries it — and is opened in memory only to test
// the login or pull with it.
//
// Every add and change is tested against the registry first (registryAuth.ts):
// a clear refusal is not saved, a registry that cannot be reached is saved with
// a warning, since the nodes may see a network the orchestrator does not.

export interface RegistryRouterDeps {
  repo: Repository;
  /** The secret box, or null when SECRETS_KEY is missing or invalid — then the feature is off. */
  box: SecretBox | null;
  /** Why the box is missing, for the panel. */
  keyProblem: string | null;
  /** Tests a login against its registry; injected so tests never reach one. */
  testLogin?: (login: RegistryLogin) => Promise<LoginTestResult>;
  /** Lists an image's tags with a login; injected so tests never reach a registry. */
  listTags?: (image: string, login: RegistryLogin) => Promise<RegistryTagsAnswer>;
  now?: () => Date;
}

/** The password of a stored login, opened, or null when this installation's key cannot open it. */
export function openCredentialSecret(box: SecretBox, row: CredentialRecord): string | null {
  try {
    return box.open(row.secret, credentialAad(row.id, row.kinds));
  } catch (err) {
    if (err instanceof SecretBoxError) return null;
    throw err;
  }
}

/**
 * After a key rotation (`SECRETS_KEY_PREVIOUS` set): seal every login still
 * under the old key with the new one, so the old key can be removed. Returns
 * how many moved; a login no key opens is left alone and counted apart.
 */
export async function rewrapCredentials(repo: Repository, box: SecretBox): Promise<{ moved: number; unreadable: number }> {
  let moved = 0;
  let unreadable = 0;
  for (const row of await repo.listCredentials()) {
    if (!box.needsRewrap(row.secret)) continue;
    const secret = openCredentialSecret(box, row);
    if (secret === null) {
      unreadable++;
      continue;
    }
    await repo.updateCredential(row.id, { secret: box.seal(secret, credentialAad(row.id, row.kinds)) });
    moved++;
  }
  return { moved, unreadable };
}

const UNREADABLE = 'this login was stored with another SECRETS_KEY and cannot be opened — type its password or token again';

export function createRegistryRouter(deps: RegistryRouterDeps): Router {
  const { repo, box, keyProblem } = deps;
  const testLogin = deps.testLogin ?? ((login: RegistryLogin) => testRegistryLogin(login));
  const listTags = deps.listTags ?? ((image: string, login: RegistryLogin) => registryTags(image, login));
  const now = deps.now ?? (() => new Date());
  const router = Router();

  /** Names of the accounts that added and changed logins, for the list. */
  const namesFor = async (rows: CredentialRecord[]) => {
    const ids = [...new Set(rows.flatMap((r) => [r.createdBy, r.updatedBy]).filter((id): id is string => Boolean(id)))];
    const names = new Map<string, string>();
    for (const id of ids) {
      const user = await repo.getUser(id);
      if (user) names.set(id, user.displayName || user.email);
    }
    return (id: string | null) => (id ? (names.get(id) ?? null) : null);
  };

  const off = (res: Response) => res.status(503).json({ error: keyProblem ?? 'registry logins are off', code: 'secrets_key_missing' });

  const record = (id: string, test: LoginTestResult) =>
    repo.updateCredential(id, { lastTest: { at: now().toISOString(), result: test.result, message: test.message } });

  router.get('/registries', async (req: Request, res: Response) => {
    const principal = principalOf(req);
    const manage = holdsPlatformPermission(principal, 'registries.manage');
    if (!manage && !holdsPlatformPermission(principal, 'registries.use')) {
      return res.status(403).json({ error: 'your account may not do this', permission: 'registries.use' });
    }
    const rows = await repo.listCredentials();
    const registries = rows.filter((r) => r.kinds.includes('registry'));
    const names = await namesFor(registries);
    return res.json({
      available: box !== null,
      problem: keyProblem,
      // Managers also see which servers pull with each login, so removing one can say who is affected.
      items: manage
        ? await Promise.all(registries.map(async (r) => ({ ...publicCredential(r, names), servers: await repo.listServersUsingCredential(r.id) })))
        : registries.map(pickableCredential),
    });
  });

  router.post('/registries', requirePlatformPermission('registries.manage'), async (req: Request, res: Response) => {
    if (!box) return off(res);
    const parsed = parseCredentialInput(req.body, false);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    const { label, kinds, host, username, secret } = parsed.input as Required<typeof parsed.input>;

    const test = await testLogin({ host, username, password: secret });
    if (test.result === 'unauthorized') return res.status(400).json({ error: `Not saved: ${test.message}.`, test });

    const id = randomUUID();
    await repo.createCredential({ id, label, kinds, host, username, secret: box.seal(secret, credentialAad(id, kinds)), createdBy: principalOf(req).id });
    const row = (await record(id, test))!;
    return res.status(201).json({ credential: publicCredential(row, await namesFor([row])), test });
  });

  router.patch('/registries/:id', requirePlatformPermission('registries.manage'), async (req: Request, res: Response) => {
    if (!box) return off(res);
    const existing = await repo.getCredential(req.params.id);
    if (!existing) return res.status(404).json({ error: 'no such login' });
    const parsed = parseCredentialInput(req.body, true);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    const change = parsed.input;
    if (!Object.keys(change).length) return res.status(400).json({ error: 'nothing to change' });

    const kinds = change.kinds ?? existing.kinds;
    const reachesRegistry = change.host !== undefined || change.username !== undefined || change.secret !== undefined;
    let secret = change.secret;
    if (secret === undefined && (reachesRegistry || change.kinds)) {
      // The stored one is needed to test the new host or username, or to seal it for new kinds.
      const opened = openCredentialSecret(box, existing);
      if (opened === null) return res.status(409).json({ error: UNREADABLE });
      secret = opened;
    }

    let test: LoginTestResult | null = null;
    if (reachesRegistry) {
      test = await testLogin({ host: change.host ?? existing.host, username: change.username ?? existing.username, password: secret! });
      if (test.result === 'unauthorized') return res.status(400).json({ error: `Not saved: ${test.message}.`, test });
    }

    await repo.updateCredential(existing.id, {
      label: change.label,
      kinds: change.kinds,
      host: change.host,
      username: change.username,
      secret: secret !== undefined && (change.secret !== undefined || change.kinds) ? box.seal(secret, credentialAad(existing.id, kinds)) : undefined,
      updatedBy: principalOf(req).id,
    });
    const row = test ? await record(existing.id, test) : await repo.getCredential(existing.id);
    return res.json({ credential: publicCredential(row!, await namesFor([row!])), test });
  });

  router.post('/registries/:id/test', requirePlatformPermission('registries.manage'), async (req: Request, res: Response) => {
    if (!box) return off(res);
    const existing = await repo.getCredential(req.params.id);
    if (!existing) return res.status(404).json({ error: 'no such login' });
    const secret = openCredentialSecret(box, existing);
    if (secret === null) return res.status(409).json({ error: UNREADABLE });
    const test = await testLogin({ host: existing.host, username: existing.username, password: secret });
    const row = await record(existing.id, test);
    return res.json({ credential: publicCredential(row!, await namesFor([row!])), test });
  });

  router.delete('/registries/:id', requirePlatformPermission('registries.manage'), async (req: Request, res: Response) => {
    const existing = await repo.getCredential(req.params.id);
    if (!existing) return res.status(404).json({ error: 'no such login' });
    // The servers keep running; their attachment is cleared, and each says so in its activity.
    const detached = await repo.deleteCredential(existing.id);
    for (const deploymentId of detached) {
      await repo.appendDeploymentEvent(deploymentId, 'registry-login', `login changed: ${existing.label} (${existing.host}) was removed from the panel; this server now pulls without a login`);
    }
    return res.status(204).end();
  });

  // An image's tags on a private registry, asked with a login (the wizard's tag list).
  router.get('/registries/:id/tags', async (req: Request, res: Response) => {
    const principal = principalOf(req);
    if (!holdsPlatformPermission(principal, 'registries.use')) {
      return res.status(403).json({ error: 'your account may not do this', permission: 'registries.use' });
    }
    if (!box) return off(res);
    const existing = await repo.getCredential(req.params.id);
    if (!existing) return res.status(404).json({ error: 'no such login' });
    const image = typeof req.query.image === 'string' ? req.query.image.trim() : '';
    if (!image || image.length > 512) return res.status(400).json({ error: 'image is required' });
    if (!credentialFits(existing, image)) return res.status(400).json({ error: `this login is for ${existing.host}, not for that image's registry` });
    const secret = openCredentialSecret(box, existing);
    if (secret === null) return res.status(409).json({ error: UNREADABLE });
    return res.json(await listTags(image, { host: existing.host, username: existing.username, password: secret }));
  });

  return router;
}
