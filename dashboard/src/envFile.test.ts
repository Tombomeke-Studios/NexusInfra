import { describe, it, expect } from 'vitest';
import { envRowProblems, isEnvName, looksSecret, mergeEntries, parseDotEnv, rowsFromEnv, rowsToEnv, toDotEnv, type EnvRow } from './envFile';

describe('parseDotEnv', () => {
  it('reads a .env file as Fluxer ships it: comments, blanks, commented-out settings', () => {
    const text = 'FLUXER_DOMAIN=chat.example.com\n#FLUXER_EDGE_MODE=proxy\n\n  # a note\nFLUXER_EDGE_TRUSTED_PROXIES=private_ranges\r\n';
    expect(parseDotEnv(text)).toEqual({
      entries: [
        ['FLUXER_DOMAIN', 'chat.example.com'],
        ['FLUXER_EDGE_TRUSTED_PROXIES', 'private_ranges'],
      ],
      notes: [],
    });
  });

  it('understands export, quotes, escapes and trailing comments', () => {
    const text = [
      'export A=1',
      'B="two words"',
      "C='single $raw \\n'",
      'D="line\\nbreak \\"q\\""',
      'E=value # comment',
      'F=a#b',
      'G=',
      'H = spaced ',
    ].join('\n');
    expect(parseDotEnv(text).entries).toEqual([
      ['A', '1'],
      ['B', 'two words'],
      ['C', 'single $raw \\n'],
      ['D', 'line\nbreak "q"'],
      ['E', 'value'],
      ['F', 'a#b'],
      ['G', ''],
      ['H', 'spaced'],
    ]);
  });

  it('keeps the last of a name given twice, and says so', () => {
    const r = parseDotEnv('A=1\nA=2');
    expect(r.entries).toEqual([['A', '2']]);
    expect(r.notes).toEqual(['A is set twice — the last one is kept.']);
  });

  it('says which lines it could not read', () => {
    const r = parseDotEnv('JUSTANAME\nB="never closed\nC=ok');
    expect(r.entries).toEqual([['C', 'ok']]);
    expect(r.notes).toEqual(['Line 1 has no "=" — skipped.', 'Line 2: a value over several lines is not supported — skipped.']);
  });
});

describe('toDotEnv', () => {
  it('writes plain values bare and quotes the rest, so it reads back the same', () => {
    const entries: Array<[string, string]> = [
      ['A', '1'],
      ['B', 'two words'],
      ['C', 'line\nbreak'],
      ['D', 'has "quotes" and \\'],
      ['E', ' padded '],
      ['F', 'a#b'],
      ['G', ''],
    ];
    const text = toDotEnv(entries);
    expect(text.split('\n')[0]).toBe('A=1');
    expect(parseDotEnv(text).entries).toEqual(entries);
  });
});

describe('names', () => {
  it('follows the API: letters, digits, _ and ., not starting with a digit', () => {
    expect(isEnvName('FLUXER_DOMAIN')).toBe(true);
    expect(isEnvName('spring.profiles.active')).toBe(true);
    expect(isEnvName('1A')).toBe(false);
    expect(isEnvName('A B')).toBe(false);
    expect(isEnvName('')).toBe(false);
  });

  it('guesses which names hold a secret', () => {
    for (const n of ['DB_PASSWORD', 'SMTP_PASS', 'FLUXER_EMAIL_SMTP_PASSWORD', 'API_KEY', 'SECRET_KEY_BASE', 'GITHUB_TOKEN', 'PRIVATE_KEY', 'KEY']) {
      expect(looksSecret(n), n).toBe(true);
    }
    for (const n of ['FLUXER_DOMAIN', 'KEYBOARD_LAYOUT', 'TZ', 'PASSIVE_MODE_PORTS']) expect(looksSecret(n), n).toBe(false);
  });
});

describe('rows', () => {
  const row = (key: string, value = '', secret = false): EnvRow => ({ key, value, secret });

  it('turns stored variables into rows and back, dropping empty rows', () => {
    const rows = rowsFromEnv({ A: '1', S: 'x' }, ['S']);
    expect(rows).toEqual([row('A', '1'), row('S', 'x', true)]);
    expect(rowsToEnv([...rows, row('', '')])).toEqual({ env: { A: '1', S: 'x' }, secretEnvKeys: ['S'] });
  });

  it('names what is wrong per row: a bad name, a value without a name, a duplicate', () => {
    const problems = envRowProblems([row('A', '1'), row('1B', 'x'), row('', 'orphan'), row('A', '2'), row('', '')]);
    expect(problems).toEqual({
      1: 'Letters, digits, _ and . only, not starting with a digit.',
      2: 'Give this value a name.',
      3: 'A is already set above.',
    });
  });
});

describe('mergeEntries', () => {
  const row = (key: string, value = '', secret = false): EnvRow => ({ key, value, secret });

  it('adds a paste over the rows: named ones set, others kept, new secrets guessed', () => {
    const r = mergeEntries([row('A', '1'), row('B', '2', true)], [['B', 'two'], ['SMTP_PASSWORD', 'p'], ['TZ', 'UTC']], [], 'add');
    expect(r.rows).toEqual([row('A', '1'), row('B', 'two', true), row('SMTP_PASSWORD', 'p', true), row('TZ', 'UTC')]);
    expect(r.notes).toEqual([]);
  });

  it('drops empty rows when adding', () => {
    expect(mergeEntries([row('', '')], [['A', '1']], [], 'add').rows).toEqual([row('A', '1')]);
  });

  it('makes the rows exactly the text in replace mode, keeping secret marks', () => {
    const r = mergeEntries([row('A', '1', true), row('B', '2')], [['A', 'x'], ['C', '3']], [], 'replace');
    expect(r.rows).toEqual([row('A', 'x', true), row('C', '3')]);
  });

  it('never changes or drops a locked variable, and says so', () => {
    const rows = [row('POSTGRES_PASSWORD', 'gen', true), row('TZ', 'UTC')];
    const changed = mergeEntries(rows, [['POSTGRES_PASSWORD', 'mine'], ['TZ', 'UTC']], ['POSTGRES_PASSWORD'], 'add');
    expect(changed.rows[0]).toEqual(row('POSTGRES_PASSWORD', 'gen', true));
    expect(changed.notes).toEqual(['POSTGRES_PASSWORD is managed by NexusInfra for this app and keeps its value.']);
    const dropped = mergeEntries(rows, [['TZ', 'UTC']], ['POSTGRES_PASSWORD'], 'replace');
    expect(dropped.rows).toEqual([row('POSTGRES_PASSWORD', 'gen', true), row('TZ', 'UTC')]);
    expect(dropped.notes).toEqual(['POSTGRES_PASSWORD is managed by NexusInfra for this app and was kept.']);
  });
});
