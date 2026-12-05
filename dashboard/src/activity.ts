import type { DeploymentStatus, DeploymentView } from './api';

// The Overview's "Recent activity" feed, pure. Each server shows up once, worded
// as what last happened to it, at the time it happened. It used to read
// "X is crashed" and carry the server's creation time, so a crash a minute ago
// on a server made last week said "7d ago".

/** What a server's current status says happened, as the rest of a sentence. */
export function activityVerb(status: DeploymentStatus): string {
  switch (status) {
    case 'running':
      return 'is running';
    case 'stopped':
      return 'has stopped';
    case 'crashed':
      return 'has crashed';
    case 'failed':
      return 'has failed';
    case 'pending':
      return 'is starting';
    default:
      // A status this panel does not know yet still reads as a sentence.
      return `is ${String(status)}`;
  }
}

/**
 * When the server last changed: the latest of when it was created, last started
 * and last stopped (a crash sets the stop time too). Null when none is a date.
 */
export function lastChangeAt(d: Pick<DeploymentView, 'createdAt' | 'startedAt' | 'stoppedAt'>): string | null {
  let latest: string | null = null;
  let latestMs = -Infinity;
  for (const iso of [d.createdAt, d.startedAt, d.stoppedAt]) {
    if (!iso) continue;
    const ms = new Date(iso).getTime();
    if (Number.isNaN(ms) || ms <= latestMs) continue;
    latest = iso;
    latestMs = ms;
  }
  return latest;
}

export type ActivityTone = 'success' | 'danger' | 'neutral';

export interface ActivityItem {
  id: string;
  name: string;
  verb: string;
  tone: ActivityTone;
  at: string | null;
}

const toneOf = (status: DeploymentStatus): ActivityTone =>
  status === 'running' ? 'success' : status === 'crashed' || status === 'failed' ? 'danger' : 'neutral';

/** The `limit` most recently changed servers, newest first; undated ones last. */
export function recentActivity(deployments: DeploymentView[], limit = 5): ActivityItem[] {
  return deployments
    .map((d) => ({ id: d.id, name: d.name, verb: activityVerb(d.status), tone: toneOf(d.status), at: lastChangeAt(d) }))
    .sort((a, b) => {
      if (a.at === b.at) return a.id.localeCompare(b.id);
      if (!a.at) return 1;
      if (!b.at) return -1;
      return new Date(b.at).getTime() - new Date(a.at).getTime() || a.id.localeCompare(b.id);
    })
    .slice(0, limit);
}
