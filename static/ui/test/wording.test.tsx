import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { UndoHorizon, Verdict } from '@engine/types';
import { VerdictChip } from '../src/components/common';
import { HorizonBadge } from '../src/components/Lanes';
import { deployLabel, evidenceText, horizonSentence, verdictHeadline } from '../src/model';
import { assessed, engine, sample } from './fixtures';

const h = (over: Partial<UndoHorizon>): UndoHorizon => ({
  service: 'checkout',
  currentDeploymentId: 'checkout#1433',
  safeBackTo: null,
  closedBy: null,
  perDeploy: [
    { deploymentId: 'checkout#1433', verdict: 'SAFE' },
    { deploymentId: 'checkout#1432', verdict: 'UNSAFE' },
    { deploymentId: 'checkout#1431', verdict: 'UNSAFE' },
  ],
  digest: 'd',
  ...over,
});

describe('verdict chip', () => {
  const cases: [Verdict, string][] = [
    ['SAFE', '✓'],
    ['PARTIAL', '◐'],
    ['UNKNOWN', '?'],
    ['UNSAFE', '✕'],
  ];
  for (const [v, glyph] of cases) {
    it(`${v} shows ${glyph} and the word, with the glyph hidden from screen readers`, () => {
      const { container } = render(<VerdictChip verdict={v} />);
      const chip = container.querySelector('.uh-verdict')!;
      expect(chip.textContent).toBe(`${glyph}${v}`);
      expect(chip.querySelector('.uh-verdict__glyph')!.getAttribute('aria-hidden')).toBe('true');
      expect(chip.className).toContain(`uh-verdict--${v === 'SAFE' ? 'safe' : v === 'PARTIAL' ? 'partial' : v === 'UNKNOWN' ? 'unknown' : 'unsafe'}`);
    });
  }
});

describe('horizon badge wording', () => {
  it('matches the spec for a closed horizon, with a plain sentence under it', () => {
    const s = horizonSentence(h({ safeBackTo: 'checkout#1432', closedBy: { deploymentId: 'checkout#1432', verdict: 'UNSAFE', topReason: 'A migration drops column orders.legacy_ref' } }));
    expect(s.text).toBe('Safe back to #1432 · closed by #1432 (A migration drops column orders.legacy_ref)');
    expect(s.plain).toBe('Rolling back to #1432 is safe. Undoing #1432 or anything older is not safe.');
    expect(s.glyph).toBe('↶');
  });

  it('says when even the latest deploy can’t be undone, and when it can’t be verified', () => {
    expect(horizonSentence(h({ closedBy: { deploymentId: 'checkout#1433', verdict: 'UNSAFE', topReason: 'X' } })).text).toBe('No safe rollback · closed by #1433 (X)');
    const u = horizonSentence(h({ closedBy: { deploymentId: 'checkout#1433', verdict: 'UNKNOWN', topReason: 'Migrations for checkout #1433 are missing' } }));
    expect(u.tone).toBe('unknown');
    expect(u.plain).toBe('Even undoing the latest deploy (#1433) can’t be verified.');
  });

  it('says fully open when only the oldest deploy closes it, and handles one deploy', () => {
    const open = horizonSentence(h({ safeBackTo: 'checkout#1431', closedBy: { deploymentId: 'checkout#1431', verdict: 'UNKNOWN', topReason: 'No earlier deploy to return to' } }));
    expect(open.text).toBe('Safe back to #1431 · back to the first recorded deploy');
    expect(horizonSentence(h({ safeBackTo: 'checkout#1428', closedBy: { deploymentId: 'checkout#1428', verdict: 'UNKNOWN', topReason: 'No earlier deploy', startOfLedger: true } })).tone).toBe('open');
    expect(horizonSentence(h({ perDeploy: [{ deploymentId: 'checkout#1433', verdict: 'UNKNOWN' }] })).text).toBe('Only #1433 recorded');
  });

  it('renders the sample checkout badge from the engine', async () => {
    const e = await engine();
    const hz = e.undoHorizon(await sample(), 'checkout');
    expect(hz.safeBackTo).toBe('checkout#1432');
    expect(hz.closedBy?.deploymentId).toBe('checkout#1432');
    render(<HorizonBadge horizon={hz} />);
    expect(screen.getByTestId('horizon-checkout').textContent).toMatch(/^↶Safe back to #1432 · closed by #1432 \(.+\)Rolling back to #1432 is safe\./);
  });
});

describe('plain language', () => {
  it('labels deploys with a space and drops the service inside its own lane', () => {
    expect(deployLabel('checkout#1432')).toBe('checkout #1432');
    expect(deployLabel('checkout#1432', 'checkout')).toBe('#1432');
    expect(deployLabel('billing#88', 'checkout')).toBe('billing #88');
  });

  it('explains saved-record formats and migration classes inline (no bare jargon)', async () => {
    const d = await assessed('checkout#1432');
    const r = d.assessment.reasons.find((x) => x.rule === 'R2-format')!;
    const t = evidenceText({ kind: 'format', ref: 'order.v2' }, r);
    expect(t.explain).toMatch(/stay in the database after a rollback/);
    const m = evidenceText({ kind: 'migration', ref: 'db/migrations/0042_drop_legacy_ref.sql', line: 2, excerpt: 'ALTER TABLE orders DROP COLUMN legacy_ref', migrationClass: 'destroy' }, r);
    expect(m.label).toBe('db/migrations/0042_drop_legacy_ref.sql:2');
    expect(m.explain).toBe('Destroy: deletes data; redeploying old code can’t bring it back.');
  });

  it('headline never claims more than the record supports', async () => {
    expect(verdictHeadline((await assessed('checkout#1433')).assessment)).toBe('Rolling checkout back to #1432 looks safe, based on what was recorded.');
    expect(verdictHeadline((await assessed('checkout#1432')).assessment)).toMatch(/^Don’t roll checkout back to #1431: \d changes can’t be undone by redeploying\.$/);
  });
});

describe('engine used by tests and the dev harness', () => {
  it('reports real vs DEV_ENGINE_STUB (never silently)', async () => {
    const { loadEngine } = await import('../src/engine');
    const l = await loadEngine();
    expect(l.engine).not.toBeNull();
    // The real engine (app/src/engine) now exports every function the UI uses; the stub must not be in play.
    expect({ kind: l.kind, missing: l.missing }).toEqual({ kind: 'engine', missing: [] });
  });
});

describe('reason detail does not repeat the SQL excerpt', () => {
  it('drops “path line N: <statement>” from the prose and keeps the explanation', async () => {
    const { detailWithoutEvidence } = await import('../src/model');
    const r = {
      rule: 'R1-schema' as const,
      severity: 'block' as const,
      deploymentId: 'checkout#1432',
      title: 't',
      detail: 'Redeploying older code does not bring back a dropped column or its data. db/migrations/0042_drop_legacy_ref.sql line 2: ALTER TABLE orders DROP COLUMN legacy_ref;',
      evidence: [{ kind: 'migration' as const, ref: 'db/migrations/0042_drop_legacy_ref.sql', line: 2, excerpt: 'ALTER TABLE orders DROP COLUMN legacy_ref;', migrationClass: 'destroy' as const }],
    };
    expect(detailWithoutEvidence(r)).toBe('Redeploying older code does not bring back a dropped column or its data.');
    const card = (await assessed('checkout#1432')).assessment.reasons.find((x) => x.rule === 'R1-schema')!;
    expect(detailWithoutEvidence(card)).not.toMatch(/ALTER TABLE/);
  });
});
