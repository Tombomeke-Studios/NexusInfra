import { describe, it, expect, vi } from 'vitest';
import { useWriteAheadLog } from './db.js';

// The real switch is checked against SQLite in prisma.integration.test.ts.
describe('useWriteAheadLog', () => {
  it('asks SQLite for WAL and reports the mode it answers', async () => {
    const $queryRawUnsafe = vi.fn().mockResolvedValue([{ journal_mode: 'wal' }]);
    expect(await useWriteAheadLog({ $queryRawUnsafe } as never, 'file:/data/orchestrator.db')).toBe('wal');
    expect($queryRawUnsafe).toHaveBeenCalledWith('PRAGMA journal_mode = WAL');
  });

  it('leaves PostgreSQL alone', async () => {
    const $queryRawUnsafe = vi.fn();
    expect(await useWriteAheadLog({ $queryRawUnsafe } as never, 'postgresql://db/nexus')).toBeNull();
    expect($queryRawUnsafe).not.toHaveBeenCalled();
  });
});
