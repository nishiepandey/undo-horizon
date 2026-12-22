// WCAG AA contrast for the fallback palette in styles.css (used outside Jira, or if a token is missing).
// Inside Jira the ADS tokens apply; ADS publishes them as AA-compliant pairs.
import { describe, expect, it } from 'vitest';
import css from '../src/styles.css?raw';

function block(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  const body = css.slice(start, css.indexOf('}', start));
  const vars: Record<string, string> = {};
  for (const m of body.matchAll(/(--hs-[\w-]+):\s*var\(--ds-[\w-]+,\s*(#[0-9a-f]{6,8})\)/gi)) vars[m[1]!] = m[2]!;
  return vars;
}

function lum(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}
function ratio(a: string, b: string): number {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

// Text/background pairs the UI actually renders.
const PAIRS: [string, string][] = [
  ['--hs-text', '--hs-surface'],
  ['--hs-text', '--hs-surface-sunken'],
  ['--hs-text-subtle', '--hs-surface'],
  ['--hs-text-subtle', '--hs-surface-sunken'],
  ['--hs-text-subtlest', '--hs-surface'],
  ['--hs-link', '--hs-surface'],
  ['--hs-text-inverse', '--hs-brand'],
  ['--hs-text-inverse', '--hs-danger-bold'],
  ['--hs-success-text', '--hs-success-bg'],
  ['--hs-danger-text', '--hs-danger-bg'],
  ['--hs-warning-text', '--hs-warning-bg'],
  ['--hs-info-text', '--hs-info-bg'],
  ['--hs-discovery-text', '--hs-discovery-bg'],
  ['--hs-text', '--hs-mark-bg'],
  ['--hs-text', '--hs-danger-bg'],
  ['--hs-text', '--hs-success-bg'],
  ['--hs-text', '--hs-warning-bg'],
  ['--hs-text', '--hs-info-bg'],
];

describe('fallback palette contrast (WCAG AA, 4.5:1)', () => {
  for (const [name, sel] of [
    ['light', ':root'],
    ['dark', "html[data-color-mode='dark']"],
  ] as const) {
    it(name, () => {
      const v = block(sel);
      const failures = PAIRS.filter(([f, b]) => v[f] && v[b])
        .map(([f, b]) => [f, b, ratio(v[f]!, v[b]!)] as const)
        .filter(([, , r]) => r < 4.5)
        .map(([f, b, r]) => `${f} on ${b}: ${r.toFixed(2)}`);
      expect(Object.keys(v).length).toBeGreaterThan(20);
      expect(failures).toEqual([]);
    });
  }
});
