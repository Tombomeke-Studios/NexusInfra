/**
 * How long a server gets to shut down when it is stopped, before Docker kills it.
 *
 * Docker's default is 10 seconds. A server that writes its data on the way out
 * — a database, a Minecraft world, Fluxer (which asks for 130 s) — can be killed
 * mid-write by that. Stored per server by the orchestrator and set by the agent
 * as the container's `StopTimeout`, so every stop of it waits that long: the stop
 * button, an image update's recreate, a move.
 *
 * Shared because both sides check it: the agent does not trust a number that
 * arrived over the broker any more than the orchestrator trusts a request.
 */

export const STOP_TIMEOUT_MAX_SEC = 600;

/**
 * A stop timeout in whole seconds (1 to 600), `null` for Docker's default
 * (sent as null or empty), or `undefined` when the value is not one.
 */
export function parseStopTimeout(value: unknown): number | null | undefined {
  if (value === null || value === '') return null;
  const n = typeof value === 'string' ? Number(value.trim()) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > STOP_TIMEOUT_MAX_SEC) return undefined;
  return n;
}
