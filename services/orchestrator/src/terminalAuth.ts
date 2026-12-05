import { checkSessionToken } from './auth.js';
import { can, resolveRole } from './access.js';
import { resolveContainerTarget } from './api.js';
import { teamStandingOn } from './accessGuard.js';
import type { DeploymentDetail, Repository } from './types.js';

/**
 * Who may open a server's interactive terminal (#71) — a root shell inside the
 * container, the most dangerous thing the panel offers. Returns the deployment
 * and its container when every check passes, null otherwise; the caller closes
 * the socket without saying why.
 *
 * - **A JWT whose session still exists** (#227). The handshake used to verify
 *   only the signature, so signing out, "sign out everywhere" or removing a
 *   person did not stop a terminal opening until the token expired.
 *   Only a JWT: an API token (#228) is not accepted here — the method-based scope
 *   rule would read the upgrade as a safe GET, and a script has `POST /exec`.
 * - **A second factor**, where the installation requires one (#229).
 * - **Console access on this server**, not just any valid login.
 */
export async function authorizeTerminal(
  deps: { repo: Repository; totpRequired: () => boolean },
  token: string | null,
  deploymentId: string
): Promise<{ detail: DeploymentDetail; containerId: string } | null> {
  const { repo } = deps;
  if (!token) return null;
  const check = await checkSessionToken(repo, token);
  if (!check.ok) return null;
  const { principal } = check;
  if (deps.totpRequired() && principal.mfa !== true) return null;

  const detail = await repo.getDeployment(deploymentId);
  const target = resolveContainerTarget(detail);
  if (target.status !== 200 || !detail || !target.containerId) return null;

  const caller = await repo.getUser(principal.id);
  const share = caller ? await repo.getSubuserFor(detail.id, caller.email) : null;
  const grant = share?.status === 'active' && share.userId === principal.id ? share : null;
  // A member's role, or admin for the team's owner — the same answer the access guard gets.
  const membership = await teamStandingOn(repo, detail.teamId, principal.id);
  const role = resolveRole({ principal, ownerId: detail.userId, teamId: detail.teamId, grant, membership });
  if (!can(role, 'console.connect')) return null;

  return { detail, containerId: target.containerId };
}
