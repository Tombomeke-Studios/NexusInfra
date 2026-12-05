import { describe, it, expect } from 'vitest';
import { isLegacyDatabase, lanConnection, serverConnection } from './databaseView';

const db = { name: 'site_db1', username: 'u_site_ab12cd', host: 'site_db1', port: 3306, lanHost: null, lanPort: null };

describe('databaseView', () => {
  it('shows how the server reaches it: by name, on the engine port', () => {
    expect(serverConnection(db)).toBe('u_site_ab12cd@site_db1:3306');
  });

  it('has a LAN address only when exposed', () => {
    expect(lanConnection(db)).toBeNull();
    expect(lanConnection({ lanHost: '192.168.0.229', lanPort: 31000 })).toBe('192.168.0.229:31000');
  });

  it('flags a database from before #490 — listed at an address its server cannot reach', () => {
    expect(isLegacyDatabase(db)).toBe(false);
    expect(isLegacyDatabase({ name: 'site_db1', host: 'localhost' })).toBe(true);
  });
});
