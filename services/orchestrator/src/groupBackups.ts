// Backups of a whole group (group extras): one server backup per member, taken
// together through each member's own `takeBackup`, and kept by the group — its
// newest GROUP_BACKUPS_KEPT — rather than by each member's retention policy.
// Restoring goes through the group runner (groupRun.ts).

import { takeBackup, type BackupDeps } from './backups.js';
import type { DeploymentDetail, GroupBackupRecord, ServerBackupRecord } from './types.js';

/** How many backups a group keeps; older ones go, with their parts, after each new one. */
export const GROUP_BACKUPS_KEPT = 5;

export interface GroupBackupView extends GroupBackupRecord {
  /** Total size of its parts. */
  sizeBytes: number;
  parts: Array<{ id: string; deploymentId: string; sizeBytes: number; offsite: string | null }>;
}

export async function groupBackupView(deps: BackupDeps, backup: GroupBackupRecord): Promise<GroupBackupView> {
  const parts = await deps.repo.listGroupBackupParts(backup.id);
  return {
    ...backup,
    sizeBytes: parts.reduce((sum, p) => sum + p.sizeBytes, 0),
    parts: parts.map((p) => ({ id: p.id, deploymentId: p.deploymentId, sizeBytes: p.sizeBytes, offsite: p.offsite })),
  };
}

/**
 * Back up every member. One that fails marks the whole backup failed (named in
 * its note); the parts that were taken stay with it, so nothing is thrown away.
 */
export async function takeGroupBackup(
  deps: BackupDeps,
  groupId: string,
  members: DeploymentDetail[],
  by: { userId: string } | 'schedule'
): Promise<GroupBackupRecord> {
  const { repo } = deps;
  const record = await repo.createGroupBackup({ groupId, createdBy: by === 'schedule' ? 'schedule' : by.userId });
  const failures: string[] = [];
  for (const member of members) {
    const outcome = await takeBackup(deps, member.id, { by: by === 'schedule' ? 'schedule' : 'user', groupBackupId: record.id });
    if (!outcome.ok) failures.push(`${member.serviceName ?? member.name}: ${outcome.error}`);
  }
  const done = (await repo.updateGroupBackup(record.id, failures.length ? { status: 'failed', note: failures.join('; ') } : { status: 'ready' })) ?? record;
  await expireGroupBackups(deps, groupId);
  return done;
}

/** Delete a group backup and every part of it still there, files first. */
export async function deleteGroupBackup(deps: BackupDeps, backupId: string): Promise<void> {
  const { repo } = deps;
  for (const part of await repo.listGroupBackupParts(backupId)) await removePart(deps, part);
  await repo.deleteGroupBackup(backupId);
}

async function removePart(deps: BackupDeps, part: ServerBackupRecord): Promise<void> {
  try {
    const owner = await deps.repo.getDeployment(part.deploymentId);
    await deps.remove(await deps.agentUrlFor(owner?.nodeId ?? null), part.ref);
  } catch {
    // As a server's own delete: the record goes even when the file is already gone.
  }
  await deps.repo.deleteBackup(part.id);
}

/** Keep the newest GROUP_BACKUPS_KEPT; one still being taken is never counted or removed. */
export async function expireGroupBackups(deps: BackupDeps, groupId: string): Promise<number> {
  const finished = (await deps.repo.listGroupBackups(groupId)).filter((b) => b.status !== 'running');
  const old = finished.slice(GROUP_BACKUPS_KEPT);
  for (const b of old) await deleteGroupBackup(deps, b.id);
  return old.length;
}
