import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Every page used to carry its own copy of the wrapper style, with widths that
// drifted apart (900 beside 960, 1100 beside 1080). The `.page` class and its
// width modifiers in components.css are now the one wrapper; this keeps a new
// page from quietly starting a copy again.

const pagesDir = join(__dirname, 'pages');
const pages = readdirSync(pagesDir).filter((f) => f.endsWith('.tsx') && !f.includes('.test.') && !f.includes('.stub.'));

describe('page wrappers', () => {
  it.each(pages)('%s does not hand-roll a centred page column', (file) => {
    const source = readFileSync(join(pagesDir, file), 'utf8');
    expect(source).not.toMatch(/margin:\s*'0 auto'/);
    expect(source).not.toMatch(/className="page[^"]*"\s+style=\{\{[^}]*maxWidth/);
  });
});
