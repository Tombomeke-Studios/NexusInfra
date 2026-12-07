import { describe, it, expect } from 'vitest';
import { hasPermission } from './platformAccess';

describe('hasPermission', () => {
  it('reads the list /me answered', () => {
    const me = { permissions: ['servers.create' as const, 'nodes.view' as const] };
    expect(hasPermission(me, 'nodes.view')).toBe(true);
    expect(hasPermission(me, 'nodes.manage')).toBe(false);
  });

  it('grants nothing without an account or without the list (an older orchestrator)', () => {
    expect(hasPermission(null, 'servers.create')).toBe(false);
    expect(hasPermission({}, 'accounts.view')).toBe(false);
  });
});
