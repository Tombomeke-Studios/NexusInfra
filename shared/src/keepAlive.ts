// Keeping long-lived connections from looking idle.
//
// The console's log stream and the terminal can sit silent for minutes — a game
// server with nobody on it logs nothing. Proxies close a connection that carries
// nothing for a while: Cloudflare after 100 s, and Node's own fetch gives up on a
// response body that stalls for 300 s. The console then said "the log stream
// ended" and the terminal "[session closed]" on any quiet server reached through
// one. A small message on a timer keeps them open.

/** How often a quiet stream says something; well under Cloudflare's 100 s. */
export const KEEP_ALIVE_MS = 25_000;

/**
 * Call `beat` every `ms` until the returned stop function runs. The timer is
 * unref'd, so an open stream never holds the process up on shutdown.
 */
export function keepAlive(beat: () => void, ms: number = KEEP_ALIVE_MS): () => void {
  const timer = setInterval(() => {
    try {
      beat();
    } catch {
      // The connection is going away; its close handler stops the timer.
    }
  }, ms);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** An SSE comment line: ignored by EventSource and by the panel's reader, but bytes on the wire. */
export const SSE_KEEP_ALIVE = ': keep-alive\n\n';
