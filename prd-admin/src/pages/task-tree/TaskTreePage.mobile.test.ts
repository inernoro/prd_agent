import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('./taskTree.css', import.meta.url), 'utf8');
const page = readFileSync(new URL('./TaskTreePage.tsx', import.meta.url), 'utf8');
const mobileRules = css.slice(css.indexOf('@media (max-width: 640px)'));

describe('TaskTreePage mobile layout contract', () => {
  it('uses the shared page header, whose segments scroll instead of wrapping', () => {
    expect(page).toContain('<PageHeader');
    expect(page).not.toContain('tt-top');
  });

  it('stacks the canvas and details panel within the phone width', () => {
    expect(mobileRules).toMatch(/\.tt-main\s*\{[^}]*flex-direction:\s*column/s);
    expect(mobileRules).toMatch(/\.tt-stage\s*\{[^}]*min-height:\s*320px/s);
    expect(mobileRules).toMatch(/\.tt-side\s*\{[^}]*width:\s*100%/s);
  });
});
