import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { Loading } from './Loading';

describe('Loading', () => {
  it('is a status line saying Loading…', () => {
    render(<Loading />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading…');
    expect(screen.getByRole('status')).toHaveClass('loading');
  });

  // The `.empty` block is for "nothing here"; used for waiting it looked like a
  // big blank panel. Every page uses <Loading /> instead.
  it('is used instead of the empty-state block on every page', () => {
    const dir = join(__dirname, '..', 'pages');
    const offenders = readdirSync(dir)
      .filter((f) => f.endsWith('.tsx') && !f.endsWith('.test.tsx'))
      .filter((f) => /className="empty"[^>]*>\s*Loading/.test(readFileSync(join(dir, f), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
