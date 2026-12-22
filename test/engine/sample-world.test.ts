import { describe, expect, it } from 'vitest';
import {
  SAMPLE_DROP_MIGRATION_PATH,
  SAMPLE_ISSUES,
  assess,
  bindSampleIssueKeys,
  sampleLedger,
  undoHorizon,
  validateLedger,
  type Deployment,
} from '../../src/engine';
import { byId } from './helpers';

const undo = (id: string, ledger: Deployment[] = sampleLedger()) =>
  assess(ledger, { service: id.split('#')[0]!, undoDeploymentId: id });
const summary = (id: string, ledger?: Deployment[]) =>
  undo(id, ledger).reasons.map((r) => `${r.severity} ${r.rule} ${r.deploymentId}${r.mitigableByFlag ? ` flag:${r.mitigableByFlag}` : ''}`);

const DROP_TITLE = (target: string) =>
  `0042_drop_legacy_ref.sql line 2 drops column orders.legacy_ref; ${target} still uses it, and redeploying cannot bring the data back`;
const FORMAT_TITLE = (target: string) =>
  `${target} cannot read order.v2 (version 2 of saved order records), which checkout#1432 started saving`;
const DEP_TITLE = 'billing#88 relies on checkout#1432 (reads legacy_ref_v2); roll billing#88 back first or keep checkout#1432';
const CONFIG_TITLE = (target: string) => `checkout#1431 removed the config setting LEGACY_REF_MODE, which ${target} still reads`;
const BACKFILL_TITLE = 'Backfilled invoice.v2 totals for all open invoices cannot be undone by redeploying';

describe('sample world', () => {
  it('is a valid ledger of 9 deploys, labelled sandbox, with 4 owner issues', () => {
    const l = sampleLedger();
    expect(validateLedger(l).ok).toBe(true);
    expect(l.map((d) => d.id)).toEqual([
      'checkout#1428',
      'checkout#1429',
      'checkout#1430',
      'checkout#1431',
      'checkout#1432',
      'checkout#1433',
      'billing#86',
      'billing#87',
      'billing#88',
    ]);
    expect(l.every((d) => d.source === 'sandbox')).toBe(true);
    const keys = new Set(l.flatMap((d) => [...d.issueKeys, ...d.flags.flatMap((f) => f.guards), ...(d.irreversibleOps ?? []).map((o) => o.issueKey!)]));
    expect([...keys].sort()).toEqual(SAMPLE_ISSUES.map((i) => i.key).sort());
    expect(sampleLedger()).not.toBe(sampleLedger());
  });

  it('verdict table', () => {
    const table = Object.fromEntries(
      ['checkout#1433', 'checkout#1432', 'checkout#1431', 'checkout#1430', 'checkout#1429', 'checkout#1428', 'billing#88', 'billing#87', 'billing#86'].map(
        (id) => [id, undo(id).verdict],
      ),
    );
    expect(table).toEqual({
      'checkout#1433': 'SAFE',
      'checkout#1432': 'UNSAFE',
      'checkout#1431': 'UNSAFE',
      'checkout#1430': 'UNSAFE',
      'checkout#1429': 'UNSAFE',
      'checkout#1428': 'UNKNOWN',
      'billing#88': 'SAFE',
      'billing#87': 'UNSAFE',
      'billing#86': 'UNKNOWN',
    });
  });

  it('undo checkout#1433: SAFE, roll back to #1432', () => {
    const a = undo('checkout#1433');
    expect(a.reasons).toEqual([]);
    expect(a.targetDeploymentId).toBe('checkout#1432');
    expect(a.paths.map((p) => p.kind)).toEqual(['rollback', 'fix-forward']);
  });

  it('undo checkout#1432: R1 destroy (0042 line 2), R2 order.v2 from #1432, R3 billing#88; partial to #1432; flag-off; fix-forward', () => {
    const a = undo('checkout#1432');
    expect(a.verdict).toBe('UNSAFE');
    expect(a.targetDeploymentId).toBe('checkout#1431');
    expect(a.revertedDeploymentIds).toEqual(['checkout#1432', 'checkout#1433']);
    expect(summary('checkout#1432')).toEqual([
      'block R1-schema checkout#1432 flag:new-checkout',
      'block R2-format checkout#1432 flag:new-checkout',
      'block R3-dependent billing#88',
    ]);
    expect(a.reasons.map((r) => r.title)).toEqual([DROP_TITLE('checkout#1431'), FORMAT_TITLE('checkout#1431'), DEP_TITLE]);
    expect(a.reasons[0]!.evidence[0]).toEqual({
      kind: 'migration',
      ref: SAMPLE_DROP_MIGRATION_PATH,
      line: 2,
      excerpt: 'ALTER TABLE orders DROP COLUMN legacy_ref;',
      migrationClass: 'destroy',
    });
    expect(a.reasons[1]!.evidence).toEqual([
      { kind: 'format', ref: 'order.v2' },
      { kind: 'deploy', ref: 'checkout#1432' },
    ]);
    expect(a.reasons.map((r) => r.issueKey)).toEqual(['SAMPLE-2', 'SAMPLE-2', 'SAMPLE-7']);
    expect(a.paths.map((p) => [p.kind, p.verdict, p.targetDeploymentId])).toEqual([
      ['partial-rollback', 'SAFE', 'checkout#1432'],
      ['flag-off', 'PARTIAL', 'checkout#1433'],
      ['fix-forward', 'SAFE', 'checkout#1433'],
    ]);
    expect(a.paths[1]!.steps.map((s) => s.text)).toEqual(['Turn off the flag new-checkout', 'Keep checkout#1433 running (do not roll back)']);
    expect(a.paths[2]!.steps[0]!.text).toBe('Ship a fix on top of checkout#1433; owners: SAMPLE-2, SAMPLE-7');
  });

  it('undo checkout#1431: as above plus R5 LEGACY_REF_MODE; target #1430 null migrations is info', () => {
    const a = undo('checkout#1431');
    expect(a.verdict).toBe('UNSAFE');
    expect(summary('checkout#1431')).toEqual([
      'block R5-config checkout#1431 flag:new-checkout',
      'block R1-schema checkout#1432 flag:new-checkout',
      'block R2-format checkout#1432 flag:new-checkout',
      'block R3-dependent billing#88',
      'info R0-input checkout#1430',
    ]);
    expect(a.reasons.map((r) => r.title)).toEqual([
      CONFIG_TITLE('checkout#1430'),
      DROP_TITLE('checkout#1430'),
      FORMAT_TITLE('checkout#1430'),
      DEP_TITLE,
      'The target checkout#1430 has no migration list, so its own database changes are unverified',
    ]);
    expect(a.paths.map((p) => p.kind)).toEqual(['partial-rollback', 'flag-off', 'fix-forward']);
    expect(a.paths[0]!.targetDeploymentId).toBe('checkout#1432');
  });

  it('undo checkout#1430: UNSAFE with an extra R0 unknown for its own missing migrations', () => {
    const a = undo('checkout#1430');
    expect(a.verdict).toBe('UNSAFE');
    expect(summary('checkout#1430')).toEqual([
      'block R5-config checkout#1431 flag:new-checkout',
      'block R1-schema checkout#1432 flag:new-checkout',
      'block R2-format checkout#1432 flag:new-checkout',
      'block R3-dependent billing#88',
      'unknown R0-input checkout#1430',
    ]);
    expect(a.reasons[4]!.title).toBe('No migration list for checkout#1430 (CI could not read it), so its database changes are unknown');
  });

  it('undo checkout#1428: nothing earlier to return to', () => {
    const a = undo('checkout#1428');
    expect(a.verdict).toBe('UNKNOWN');
    expect(a.reasons.map((r) => r.title)).toEqual(['No earlier checkout deploy to return to, so checkout#1428 cannot be rolled back']);
  });

  it('billing: #88 SAFE (its own dependency is not a blocker), #87 UNSAFE on the backfill (R6)', () => {
    expect(undo('billing#88').reasons).toEqual([]);
    const a = undo('billing#87');
    expect(summary('billing#87')).toEqual(['block R6-irreversible billing#87']);
    expect(a.reasons[0]!.title).toBe(BACKFILL_TITLE);
    expect(a.reasons[0]!.issueKey).toBe('SAMPLE-7');
    expect(a.paths.map((p) => [p.kind, p.targetDeploymentId])).toEqual([
      ['partial-rollback', 'billing#87'],
      ['fix-forward', 'billing#88'],
    ]);
  });

  it('horizons: checkout safe back to #1432, closed by #1432; billing safe back to #87, closed by #87', () => {
    const c = undoHorizon(sampleLedger(), 'checkout');
    expect({ ...c, digest: undefined }).toEqual({
      service: 'checkout',
      currentDeploymentId: 'checkout#1433',
      safeBackTo: 'checkout#1432',
      closedBy: { deploymentId: 'checkout#1432', verdict: 'UNSAFE', topReason: DROP_TITLE('checkout#1431'), issueKey: 'SAMPLE-2' },
      perDeploy: [
        { deploymentId: 'checkout#1433', verdict: 'SAFE' },
        { deploymentId: 'checkout#1432', verdict: 'UNSAFE' },
        { deploymentId: 'checkout#1431', verdict: 'UNSAFE' },
        { deploymentId: 'checkout#1430', verdict: 'UNSAFE' },
        { deploymentId: 'checkout#1429', verdict: 'UNSAFE' },
        { deploymentId: 'checkout#1428', verdict: 'UNKNOWN' },
      ],
      digest: undefined,
    });
    const b = undoHorizon(sampleLedger(), 'billing');
    expect({ ...b, digest: undefined }).toEqual({
      service: 'billing',
      currentDeploymentId: 'billing#88',
      safeBackTo: 'billing#87',
      closedBy: { deploymentId: 'billing#87', verdict: 'UNSAFE', topReason: BACKFILL_TITLE, issueKey: 'SAMPLE-7' },
      perDeploy: [
        { deploymentId: 'billing#88', verdict: 'SAFE' },
        { deploymentId: 'billing#87', verdict: 'UNSAFE' },
        { deploymentId: 'billing#86', verdict: 'UNKNOWN' },
      ],
      digest: undefined,
    });
    expect(c.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(c.closedBy && 'startOfLedger' in c.closedBy).toBe(false);
  });

  it('startOfLedger marks a horizon closed only by the oldest deploy', () => {
    const l = sampleLedger().filter((d) => d.id !== 'billing#87');
    const h = undoHorizon(l, 'billing');
    expect(h.safeBackTo).toBe('billing#86');
    expect(h.closedBy).toEqual({
      deploymentId: 'billing#86',
      verdict: 'UNKNOWN',
      topReason: 'No earlier billing deploy to return to, so billing#86 cannot be rolled back',
      issueKey: 'SAMPLE-7',
      startOfLedger: true,
    });
  });

  it('every sample deploy declares migrations, formats and config, so no "not declared" gap appears anywhere', () => {
    for (const d of sampleLedger()) {
      expect(d.formats).toBeDefined();
      expect(d.config).toBeDefined();
      const a = undo(d.id);
      expect(a.reasons.some((r) => /did not declare/.test(r.title))).toBe(false);
      expect(a.assumptions.some((s) => /not declared/.test(s))).toBe(false);
    }
  });

  it("film's live change: 0042 DROP COLUMN -> nullable ADD COLUMN removes R1, keeps R2 and R3, changes the digest", () => {
    const before = undo('checkout#1432');
    const l = sampleLedger();
    byId(l, 'checkout#1432').migrations = [{ path: SAMPLE_DROP_MIGRATION_PATH, sql: 'ALTER TABLE orders ADD COLUMN legacy_ref_v3 text NULL;\n' }];
    const after = undo('checkout#1432', l);
    expect(after.verdict).toBe('UNSAFE');
    expect(after.reasons.map((r) => r.rule)).toEqual(['R2-format', 'R3-dependent']);
    expect(after.digest).not.toBe(before.digest);
  });

  it('removing billing#88 dependency leaves #1432 PARTIAL-able only by flag (all remaining blocks flag-gated)', () => {
    const l = sampleLedger();
    byId(l, 'billing#88').dependsOn = [];
    const a = undo('checkout#1432', l);
    expect(a.verdict).toBe('PARTIAL');
    expect(a.paths.map((p) => p.kind)).toEqual(['flag-off', 'partial-rollback', 'fix-forward']);
  });

  it('digest: excludes source, recordedBy and storage timestamps; covers content', () => {
    const base = undo('checkout#1432');
    const l = sampleLedger().map((d) => ({ ...d, source: 'ci' as const, recordedBy: 'someone-else', storedAt: '2026-12-21T00:00:00Z' }));
    expect(undo('checkout#1432', l).digest).toBe(base.digest);
    const h1 = undoHorizon(sampleLedger(), 'checkout');
    expect(undoHorizon(l, 'checkout').digest).toBe(h1.digest);
    const changed = sampleLedger();
    byId(changed, 'checkout#1433').environment = 'prod-eu';
    expect(undo('checkout#1432', changed).digest).not.toBe(base.digest);
  });

  it('bindSampleIssueKeys rebinds issue keys, flag guards and op owners without changing verdicts', () => {
    const binding = { 'SAMPLE-1': 'UH-1', 'SAMPLE-2': 'UH-2', 'SAMPLE-3': 'UH-3', 'SAMPLE-7': 'UH-4' };
    const l = bindSampleIssueKeys(sampleLedger(), binding);
    expect(JSON.stringify(l)).not.toMatch(/SAMPLE-/);
    expect(validateLedger(l).ok).toBe(true);
    const a = undo('checkout#1432', l);
    expect(a.reasons.map((r) => [r.issueKey, r.mitigableByFlag])).toEqual([
      ['UH-2', 'new-checkout'],
      ['UH-2', 'new-checkout'],
      ['UH-4', undefined],
    ]);
    expect(undoHorizon(l, 'billing').closedBy?.issueKey).toBe('UH-4');
  });
});
