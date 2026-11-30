import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';

// The tab showed the browser's blank page icon: index.html linked none.
describe('favicon', () => {
  const root = join(__dirname, '..');

  it('is linked from index.html and shipped from public/', () => {
    const html = readFileSync(join(root, 'index.html'), 'utf8');
    const href = html.match(/<link rel="icon"[^>]*href="([^"]+)"/)?.[1];
    expect(href).toBe('/favicon.svg');
    expect(existsSync(join(root, 'public', 'favicon.svg'))).toBe(true);
  });

  it('is the app bar’s hexagon', () => {
    const svg = readFileSync(join(root, 'public', 'favicon.svg'), 'utf8');
    const icons = readFileSync(join(root, 'src', 'components', 'Icons.tsx'), 'utf8');
    const hexagon = icons.match(/IconHexagon[\s\S]*?<path d="([^"]+)"/)?.[1];
    expect(hexagon).toBeTruthy();
    expect(svg).toContain(`d="${hexagon}"`);
  });
});
