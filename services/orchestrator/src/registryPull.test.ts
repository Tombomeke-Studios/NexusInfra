import { describe, it, expect, beforeEach } from 'vitest';
import { InMemoryRepository } from './repository.js';
import { SecretBox } from './secretBox.js';
import { credentialAad } from './credentials.js';
import { ensureImageOnNode, OLD_AGENT, RegistryPullError, type AgentFetch } from './registryPull.js';

// Fake key and fake registry password only; the agent is a fake too.
const box = new SecretBox(Buffer.alloc(32, 5));

describe('ensureImageOnNode', () => {
  let repo: InMemoryRepository;
  let deploymentId: string;
  let calls: { url: string; body: unknown }[];

  beforeEach(async () => {
    repo = new InMemoryRepository();
    calls = [];
    await repo.createCredential({ id: 'c1', label: 'GHCR', kinds: ['registry'], host: 'ghcr.io', username: 'bot', secret: box.seal('fake-token', credentialAad('c1', ['registry'])), createdBy: 'u1' });
    const config = await repo.createServerConfig({ userId: 'u1', name: 'app', dockerImage: 'ghcr.io/me/app:1', registryCredentialId: 'c1' });
    deploymentId = (await repo.createDeployment(config.id, null)).id;
  });

  const agent = (answers: Array<{ status: number; body: unknown }>): AgentFetch => async (url, init) => {
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const next = answers.shift()!;
    return new Response(JSON.stringify(next.body), { status: next.status, headers: { 'content-type': 'application/json' } });
  };
  const target = { agentUrl: 'http://agent', deploymentId, image: 'ghcr.io/me/app:1', registryCredentialId: 'c1' };
  const run = (fetch: AgentFetch, over: Record<string, unknown> = {}) =>
    ensureImageOnNode({ repo, box, fetch, sleep: async () => undefined }, { ...target, deploymentId, ...over });

  it('does nothing for a server without a login', async () => {
    expect(await run(agent([]), { registryCredentialId: null })).toBeNull();
    expect(calls).toEqual([]);
  });

  it('pulls with the opened login, asks until done, and records the use', async () => {
    const result = await run(
      agent([
        { status: 202, body: { id: 'j1', status: 'pulling', pulled: true } },
        { status: 200, body: { id: 'j1', status: 'pulling', pulled: true } },
        { status: 200, body: { id: 'j1', status: 'done', pulled: true, digest: 'sha256:abc' } },
      ])
    );
    expect(result).toEqual({ pulled: true, digest: 'sha256:abc' });
    expect(calls[0]).toEqual({ url: 'http://agent/images/pull', body: { image: 'ghcr.io/me/app:1', ifMissing: true, auth: { username: 'bot', password: 'fake-token', serveraddress: 'ghcr.io' } } });
    expect(calls.slice(1).map((c) => c.url)).toEqual(['http://agent/images/pull/j1', 'http://agent/images/pull/j1']);
    expect((await repo.getCredential('c1'))?.lastUsedAt).not.toBeNull();
    const events = (await repo.getDeployment(deploymentId))!.events.map((e) => e.message);
    expect(events).toContain('pulled ghcr.io/me/app:1 with login GHCR');
    expect(JSON.stringify(events)).not.toContain('fake-token');
  });

  it('forces a pull for an update, and records nothing when the image was already there', async () => {
    await run(agent([{ status: 202, body: { id: 'j', status: 'done', pulled: true } }]), { force: true });
    expect((calls[0].body as { ifMissing: boolean }).ifMissing).toBe(false);
    calls = [];
    expect(await run(agent([{ status: 200, body: { id: null, status: 'done', pulled: false, digest: null } }]))).toEqual({ pulled: false, digest: null });
  });

  it('says to update an agent that cannot pull with a login', async () => {
    await expect(run(agent([{ status: 404, body: {} }]))).rejects.toThrow(OLD_AGENT);
  });

  it('gives the reason a pull failed, and a clear error without SECRETS_KEY', async () => {
    await expect(run(agent([{ status: 202, body: { id: 'j', status: 'pulling' } }, { status: 200, body: { id: 'j', status: 'failed', error: 'unauthorized' } }]))).rejects.toThrow(/with login GHCR failed: unauthorized/);
    await expect(ensureImageOnNode({ repo, box: null, fetch: agent([]) }, { ...target, deploymentId })).rejects.toBeInstanceOf(RegistryPullError);
    await expect(ensureImageOnNode({ repo, box: new SecretBox(Buffer.alloc(32, 1)), fetch: agent([]) }, { ...target, deploymentId })).rejects.toThrow(/another SECRETS_KEY/);
  });
});
