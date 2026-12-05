import { describe, it, expect, beforeEach } from 'vitest';
import { InMemoryRepository } from './repository.js';
import { signToken } from './auth.js';
import { authorizeTerminal } from './terminalAuth.js';

// The terminal is a root shell inside the container. Its WebSocket handshake
// used to check only the token's signature, so a session that had been signed
// out or revoked could still open one until the token expired.

describe('authorizeTerminal', () => {
  let repo: InMemoryRepository;
  let deploymentId: string;
  let configId: string;
  const totpOff = () => false;

  async function user(id: string, platformRole = 'user') {
    await repo.createUser({ id, email: `${id}@example.com`, displayName: id, passwordHash: 'x', platformRole });
    return id;
  }
  async function tokenFor(id: string, opts: { mfa?: boolean; role?: 'user' | 'admin' } = {}) {
    const session = await repo.createSession({ userId: id, userAgent: null, ipAddress: null });
    return { token: signToken({ id, platformRole: opts.role ?? 'user', sessionId: session.id, mfa: opts.mfa }), sessionId: session.id };
  }

  beforeEach(async () => {
    repo = new InMemoryRepository();
    await user('owner');
    const config = await repo.createServerConfig({ userId: 'owner', name: 'mc', dockerImage: 'itzg/minecraft-server' });
    const dep = await repo.createDeployment(config.id, null);
    await repo.updateDeploymentStatus(dep.id, { status: 'running', containerId: 'c-123' });
    deploymentId = dep.id;
    configId = config.id;
  });

  it('lets the owner in with a live session', async () => {
    const { token } = await tokenFor('owner');
    const allowed = await authorizeTerminal({ repo, totpRequired: totpOff }, token, deploymentId);
    expect(allowed?.containerId).toBe('c-123');
  });

  it('refuses a token whose session was signed out', async () => {
    const { token, sessionId } = await tokenFor('owner');
    await repo.deleteSession(sessionId);
    expect(await authorizeTerminal({ repo, totpRequired: totpOff }, token, deploymentId)).toBeNull();
  });

  it('refuses a token after every session of the account was cleared', async () => {
    const { token } = await tokenFor('owner');
    await repo.deleteSessionsForUser('owner');
    expect(await authorizeTerminal({ repo, totpRequired: totpOff }, token, deploymentId)).toBeNull();
  });

  it('refuses a token that names no session, a forged one, or none at all', async () => {
    const sessionless = signToken({ id: 'owner', platformRole: 'user' });
    expect(await authorizeTerminal({ repo, totpRequired: totpOff }, sessionless, deploymentId)).toBeNull();
    expect(await authorizeTerminal({ repo, totpRequired: totpOff }, 'not-a-jwt', deploymentId)).toBeNull();
    expect(await authorizeTerminal({ repo, totpRequired: totpOff }, null, deploymentId)).toBeNull();
  });

  it('refuses a session that belongs to someone else', async () => {
    await user('other');
    const { sessionId } = await tokenFor('other');
    const borrowed = signToken({ id: 'owner', platformRole: 'user', sessionId });
    expect(await authorizeTerminal({ repo, totpRequired: totpOff }, borrowed, deploymentId)).toBeNull();
  });

  it('refuses a stranger with a valid session', async () => {
    await user('stranger');
    const { token } = await tokenFor('stranger');
    expect(await authorizeTerminal({ repo, totpRequired: totpOff }, token, deploymentId)).toBeNull();
  });

  it('asks for the second factor when the installation requires one', async () => {
    const without = await tokenFor('owner');
    const withMfa = await tokenFor('owner', { mfa: true });
    expect(await authorizeTerminal({ repo, totpRequired: () => true }, without.token, deploymentId)).toBeNull();
    expect(await authorizeTerminal({ repo, totpRequired: () => true }, withMfa.token, deploymentId)).not.toBeNull();
  });

  it('refuses a server that is not running', async () => {
    await repo.updateDeploymentStatus(deploymentId, { status: 'stopped', containerId: null });
    const { token } = await tokenFor('owner');
    expect(await authorizeTerminal({ repo, totpRequired: totpOff }, token, deploymentId)).toBeNull();
  });

  // The team's owner is not a membership row, so the terminal used to refuse
  // them on a server shared into their team while the rest of the panel let
  // them in. The guard and the terminal now ask the same question.
  describe('a server shared with a team', () => {
    beforeEach(async () => {
      await user('lead');
      await user('member');
      await repo.createTeam({ id: 'team-1', name: 'Platform', ownerId: 'lead' });
      await repo.setServerTeam(configId, 'team-1');
    });

    it("lets the team's owner in (admin on the team's servers)", async () => {
      const { token } = await tokenFor('lead');
      expect(await authorizeTerminal({ repo, totpRequired: totpOff }, token, deploymentId)).not.toBeNull();
    });

    it("follows a member's role: an operator gets in", async () => {
      await repo.addTeamMember({ teamId: 'team-1', userId: 'member', role: 'operator' });
      const { token } = await tokenFor('member');
      expect(await authorizeTerminal({ repo, totpRequired: totpOff }, token, deploymentId)).not.toBeNull();
    });

    it("follows a member's role: a viewer does not", async () => {
      await repo.addTeamMember({ teamId: 'team-1', userId: 'member', role: 'viewer' });
      const { token } = await tokenFor('member');
      expect(await authorizeTerminal({ repo, totpRequired: totpOff }, token, deploymentId)).toBeNull();
    });
  });
});
