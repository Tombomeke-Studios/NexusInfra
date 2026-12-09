import { useEffect, useState } from 'react';
import { ApiError, getCurrentUser } from '../api';
import { useDialog } from './Dialog';
import { hasPermission } from '../platformAccess';

/**
 * A port outside a node's range (#520): the API refuses it with
 * `code: 'port_outside_range'` and the ports, and lets a platform administrator
 * through when the request says `allowPortsOutsideRange`. Used by the wizard,
 * a server's Settings and Move.
 */

/** The ports a refusal was about, when it was about the node's port range only; else null. */
export function portsOutsideRange(err: unknown): number[] | null {
  if (!(err instanceof ApiError) || err.body?.code !== 'port_outside_range') return null;
  const ports = err.body.ports;
  return Array.isArray(ports) && ports.every((p) => typeof p === 'number') ? (ports as number[]) : [];
}

export interface OutsideRangeAnswer {
  /** An administrator chose "Continue anyway": send the request again with `allowPortsOutsideRange`. */
  retry: boolean;
  /** What to show otherwise (null for an error that is not an Error). */
  message: string | null;
}

/**
 * After a refused request: for a port-range refusal, an administrator is asked
 * whether to continue anyway; anyone else is told only an administrator can.
 * Any other error is passed through as its message.
 */
export function useOutsideRangeOverride(): (err: unknown) => Promise<OutsideRangeAnswer> {
  const { confirm } = useDialog();
  const [admin, setAdmin] = useState(false);
  useEffect(() => {
    void getCurrentUser()
      .then((me) => setAdmin(hasPermission(me, 'ports.outsideRange')))
      .catch(() => undefined);
  }, []);

  return async (err) => {
    const message = err instanceof Error ? err.message : null;
    const ports = portsOutsideRange(err);
    if (!ports) return { retry: false, message };
    if (!admin) return { retry: false, message: `${message}. Only a platform administrator can allow a port outside the range.` };
    const which = ports.length === 1 ? `port ${ports[0]}` : `ports ${ports.join(', ')}`;
    const retry = await confirm({
      title: `Use ${which} anyway?`,
      message: `${message ? `${message[0].toUpperCase()}${message.slice(1)}.` : ''} As an administrator you can still use ${ports.length === 1 ? 'it' : 'them'} — the server's activity notes that you did. A port something else already uses stays refused.`,
      confirmLabel: 'Continue anyway',
    });
    return { retry, message };
  };
}
