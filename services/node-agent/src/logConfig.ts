// Game server logs, capped.
//
// Docker's default `json-file` driver keeps a container's whole log for as long
// as the container lives, with no size limit — a chatty game server writes to
// it all day, on the same disk as its world. Each server container is given a
// cap of 10 MB × 3 files instead. `docker logs` (and so the console's history)
// reads across the rotated files, so nothing recent is lost.
//
// Only when the daemon would use json-file anyway: an operator who chose
// another driver (`local`, which rotates by itself, journald, Loki…) keeps it.

export const GAME_LOG_MAX_SIZE = '10m';
export const GAME_LOG_MAX_FILE = '3';

export interface LogConfig {
  Type: string;
  Config: Record<string, string>;
}

/**
 * The HostConfig.LogConfig for a server container, given the daemon's default
 * logging driver; undefined leaves the daemon's choice alone. An unknown
 * default (the daemon would not say) is taken as json-file, Docker's own default.
 */
export function logConfigFor(defaultDriver: string | undefined): LogConfig | undefined {
  if (defaultDriver !== undefined && defaultDriver !== 'json-file') return undefined;
  return { Type: 'json-file', Config: { 'max-size': GAME_LOG_MAX_SIZE, 'max-file': GAME_LOG_MAX_FILE } };
}
