import type { RegistryLogin } from './api';

// Which private registry login fits an image, pure. **Mirrors the orchestrator's
// `registryHostOf` in `credentials.ts`** — the API checks it again on save, so
// this only decides what the panel offers.

export const DOCKER_HUB = 'docker.io';
const DOCKER_HUB_ALIASES = new Set(['docker.io', 'index.docker.io', 'registry-1.docker.io', 'registry.hub.docker.com', 'hub.docker.com']);

/**
 * The registry an image is pulled from, by Docker's rule: the first part of the
 * name is a registry when there is more than one part and it has a dot, a port
 * or is `localhost`; otherwise it is Docker Hub.
 */
export function registryHostOf(image: string): string {
  const name = image.trim().toLowerCase().split('@')[0];
  const slash = name.indexOf('/');
  if (slash > 0) {
    const first = name.slice(0, slash);
    if (first.includes('.') || first.includes(':') || first === 'localhost') return DOCKER_HUB_ALIASES.has(first) ? DOCKER_HUB : first;
  }
  return DOCKER_HUB;
}

/** The image without its tag or digest: what a tag list is asked for. */
export function imageWithoutTag(image: string): string {
  const name = image.trim().split('@')[0];
  const lastSlash = name.lastIndexOf('/');
  const colon = name.indexOf(':', lastSlash + 1);
  return colon >= 0 ? name.slice(0, colon) : name;
}

/** The logins that may pull `image`: those for its registry. */
export function loginsFor<T extends Pick<RegistryLogin, 'host'>>(logins: T[], image: string): T[] {
  if (!image.trim()) return [];
  const host = registryHostOf(image);
  return logins.filter((l) => l.host === host);
}
