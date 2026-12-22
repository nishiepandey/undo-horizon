// sample world binding. Skipped until app/src/engine exports the Undo Horizon API (the engine is owned by another role).
import { describe, expect, it, vi } from 'vitest';
vi.mock('@forge/api', async () => (await import('./fakes')).apiModule());
vi.mock('@forge/kvs', async () => (await import('./fakes')).kvsModule());
import * as engine from '../../src/engine';
import type { Deployment } from '../../src/engine/types';

const e = engine as any;
const ready = ['validateDeployment', 'validateLedger', 'assess', 'undoHorizon', 'sampleLedger', 'canonicalJson', 'sha256Hex', 'bindSampleIssueKeys'].every((n) => typeof e[n] === 'function');

describe.skipIf(!ready)('Forge layer x real engine', () => {
  // What createSampleWorld does: one created issue per SAMPLE_ISSUES placeholder.
  const binding: Record<string, string> = Object.fromEntries(e.SAMPLE_ISSUES.map((s: any, i: number) => [s.key, `OPS-${11 + i}`]));
  const bindSampleLedger = (l: Deployment[]) => e.bindSampleIssueKeys(l, binding) as Deployment[];

  it('the sample ledger validates, and binding it to 4 real issues keeps every verdict and horizon', () => {
    const raw: Deployment[] = e.sampleLedger();
    const bound = bindSampleLedger(raw);
    const v = e.validateLedger(bound);
    expect(v.ok).toBe(true);
    expect(e.SAMPLE_ISSUES).toHaveLength(4);
    const refs = bound.flatMap((d) => [...d.issueKeys, ...d.flags.flatMap((f) => f.guards), ...(d.irreversibleOps ?? []).map((o) => o.issueKey ?? '')]);
    expect(refs.filter((k) => /^SAMPLE-/.test(k))).toEqual([]);
    for (const svc of [...new Set(raw.map((d) => d.service))]) {
      const a = e.undoHorizon(raw, svc);
      const b = e.undoHorizon(bound, svc);
      expect(b.perDeploy).toEqual(a.perDeploy);
      expect(b.safeBackTo).toBe(a.safeBackTo);
      expect(b.closedBy?.deploymentId ?? null).toBe(a.closedBy?.deploymentId ?? null);
      for (const d of raw.filter((x) => x.service === svc)) {
        expect(e.assess(bound, { service: svc, undoDeploymentId: d.id }).verdict).toBe(e.assess(raw, { service: svc, undoDeploymentId: d.id }).verdict);
      }
    }
  });

  it('checkout horizon is safe back to #1432, closed by #1432; undo 1433 SAFE, 1432 UNSAFE', () => {
    const bound = bindSampleLedger(e.sampleLedger());
    const h = e.undoHorizon(bound, 'checkout');
    expect(h.safeBackTo).toBe('checkout#1432');
    expect(h.closedBy?.deploymentId).toBe('checkout#1432');
    expect(e.assess(bound, { service: 'checkout', undoDeploymentId: 'checkout#1433' }).verdict).toBe('SAFE');
    expect(e.assess(bound, { service: 'checkout', undoDeploymentId: 'checkout#1432' }).verdict).toBe('UNSAFE');
  });

  it('accepts the three evidence states and bookkeeping does not change the digest', () => {
    const base = {
      id: 'svc#2', service: 'svc', seq: 2, environment: 'production', deployedAt: '2026-12-21T10:00:00Z', issueKeys: [], flags: [], dependsOn: [],
    };
    const prev = { ...base, id: 'svc#1', seq: 1, deployedAt: '2026-12-21T09:00:00Z', migrations: [], source: 'manual' };
    for (const migrations of [[], null, [{ path: 'a.sql', sql: 'CREATE INDEX i ON t(x);' }]]) {
      expect(e.validateDeployment({ ...base, migrations, formats: null, config: null, source: 'manual' }).ok).toBe(true);
    }
    const unknown = e.assess([prev, { ...base, migrations: null, source: 'manual' }], { service: 'svc', undoDeploymentId: 'svc#2' });
    expect(unknown.verdict).not.toBe('SAFE');
    const a = e.assess([prev, { ...base, migrations: [], source: 'manual', recordedBy: 'u1' }], { service: 'svc', undoDeploymentId: 'svc#2' });
    const b = e.assess([prev, { ...base, migrations: [], source: 'ci', recordedBy: 'ci' }], { service: 'svc', undoDeploymentId: 'svc#2' });
    expect(a.digest).toBe(b.digest);
  });
});
