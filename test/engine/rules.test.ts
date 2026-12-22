import { describe, expect, it } from 'vitest';
import {
  AssessRequestError,
  FIXED_ASSUMPTIONS,
  LIMITATIONS,
  NO_FORMATS_ASSUMPTION,
  assess,
  checkAssessRequest,
  type Deployment,
  type FormatDeclaration,
} from '../../src/engine';
import { dep, sql } from './helpers';

const svc = 'checkout';
const undo = (ledger: Deployment[], seq: number) => assess(ledger, { service: svc, undoDeploymentId: `${svc}#${seq}` });
const rules = (a: ReturnType<typeof undo>) => a.reasons.map((r) => `${r.severity}:${r.rule}`);

describe('request checks', () => {
  const ledger = [dep(svc, 1), dep(svc, 2), dep('billing', 1)];

  it('throws a validation error for an unknown deploy or a service mismatch', () => {
    expect(() => assess(ledger, { service: svc, undoDeploymentId: 'checkout#9' })).toThrow(AssessRequestError);
    expect(() => assess(ledger, { service: 'billing', undoDeploymentId: 'checkout#2' })).toThrow(/belongs to service "checkout"/);
    const chk = checkAssessRequest(ledger, { service: 'billing', undoDeploymentId: 'checkout#2' });
    expect(chk.ok).toBe(false);
  });

  it('throws on duplicate ids or duplicate seq rather than guessing', () => {
    expect(() => assess([...ledger, { ...dep(svc, 3), id: 'checkout#2' }], { service: svc, undoDeploymentId: 'checkout#2' })).toThrow(
      /Duplicate deployment id/,
    );
    expect(() => assess([...ledger, { ...dep(svc, 2), id: 'x' }], { service: svc, undoDeploymentId: 'checkout#2' })).toThrow(/two deploys/);
  });
});

describe('R0-input', () => {
  it('no earlier deploy: UNKNOWN with one R0 reason and only fix-forward / partial paths', () => {
    const a = undo([dep(svc, 1), dep(svc, 2)], 1);
    expect(a.verdict).toBe('UNKNOWN');
    expect(a.targetDeploymentId).toBeNull();
    expect(rules(a)).toEqual(['unknown:R0-input']);
    expect(a.reasons[0]!.title).toMatch(/No earlier checkout deploy to return to/);
    expect(a.paths.map((p) => p.kind)).toEqual(['partial-rollback', 'fix-forward']);
  });

  it.each([
    ['migrations', { migrations: null }],
    ['formats', { formats: null }],
    ['config', { config: null }],
  ] as const)('reverted %s === null is UNKNOWN, never SAFE', (_, over) => {
    const a = undo([dep(svc, 1), dep(svc, 2, over as Partial<Deployment>)], 2);
    expect(a.verdict).toBe('UNKNOWN');
    expect(rules(a)).toEqual(['unknown:R0-input']);
    expect(a.paths.map((p) => p.kind)).toEqual(['fix-forward']);
  });

  it('target with null migrations is only info', () => {
    const a = undo([dep(svc, 1, { migrations: null }), dep(svc, 2)], 2);
    expect(a.verdict).toBe('SAFE');
    expect(a.reasons.map((r) => [r.severity, r.title])).toEqual([
      ['info', 'The target checkout#1 has no migration list, so its own database changes are unverified'],
    ]);
  });

  it('seq order that disagrees with deploy times is UNKNOWN', () => {
    const a = undo([dep(svc, 1), dep(svc, 2, { deployedAt: '2025-01-01T00:00:00Z' })], 2);
    expect(a.verdict).toBe('UNKNOWN');
    expect(a.reasons[0]!.title).toMatch(/numbered after checkout#1 but recorded as deployed earlier/);
  });
});

describe('R1-schema', () => {
  const m = (text: string, path = 'db/0042_x.sql') => ({ migrations: [sql(path, text)] });

  it('contract and destroy block, with file:line evidence and the target named', () => {
    const a = undo([dep(svc, 1), dep(svc, 2, m('-- note\nALTER TABLE orders RENAME COLUMN ref TO reference;'))], 2);
    expect(a.verdict).toBe('UNSAFE');
    const r = a.reasons[0]!;
    expect(r).toMatchObject({ rule: 'R1-schema', severity: 'block', deploymentId: 'checkout#2', issueKey: 'CHECKOUT-2' });
    expect(r.title).toBe('0042_x.sql line 2 renames column orders.ref to reference; checkout#1 still expects orders.ref as it was');
    expect(r.evidence[0]).toMatchObject({ kind: 'migration', ref: 'db/0042_x.sql', line: 2, migrationClass: 'contract' });
  });

  it('rewrite and unknown are UNKNOWN', () => {
    expect(undo([dep(svc, 1), dep(svc, 2, m("UPDATE orders SET s = 'x';"))], 2).verdict).toBe('UNKNOWN');
    expect(undo([dep(svc, 1), dep(svc, 2, m('CALL p();'))], 2).verdict).toBe('UNKNOWN');
    expect(undo([dep(svc, 1), dep(svc, 2, m('x', 'db/migrate/1.rb'))], 2).verdict).toBe('UNKNOWN');
  });

  it('expand-only annotation makes it SAFE and records the assumption', () => {
    const a = undo([dep(svc, 1), dep(svc, 2, m("-- undo-horizon: expand-only\nUPDATE orders SET s = 'x';"))], 2);
    expect(a.verdict).toBe('SAFE');
    expect(a.assumptions).toContain('db/0042_x.sql:1 declared expand-only by author');
  });

  it('window context spans deploys: add in #2, backfill and drop in #3 do not destroy old data', () => {
    const ledger = [
      dep(svc, 1),
      dep(svc, 2, m('ALTER TABLE orders ADD COLUMN v2 text NULL;')),
      dep(svc, 3, m('UPDATE orders SET v2 = ref;\nALTER TABLE orders DROP COLUMN v2;')),
    ];
    const a = undo(ledger, 2);
    expect(a.reasons.map((r) => r.evidence[0]?.migrationClass)).toEqual(['contract']);
    expect(a.reasons[0]!.title).toMatch(/redeploying checkout#1 does not recreate it/);
    // undoing only #3: v2 predates the window, so dropping it destroys data
    expect(undo(ledger, 3).reasons[0]!.evidence[0]?.migrationClass).toBe('destroy');
  });
});

/** Seed reference/model.py, translated: one deploy per step after a target T. */
describe('R2-format (seed reference/model.py)', () => {
  const steps: [string, string[]][] = [
    ['activateReader', ['v1', 'v2']],
    ['persist', ['v2']],
    ['persist', ['v1']],
  ];
  function ledgerFor(target: string[], ss: [string, string[]][], initial = ['v1'], reader = ['v1']): Deployment[] {
    const out: Deployment[] = [dep(svc, 1, { formats: { reads: target, writes: initial } })];
    let reads = reader;
    ss.forEach(([kind, values], i) => {
      let writes: string[] = [];
      if (kind === 'activateReader') reads = values;
      else writes = values;
      out.push(dep(svc, i + 2, { formats: { reads, writes } }));
    });
    return out;
  }
  const missing = (a: ReturnType<typeof undo>, sev: 'block' | 'info') =>
    a.reasons.filter((r) => r.rule === 'R2-format' && r.severity === sev).flatMap((r) => r.evidence.filter((e) => e.kind === 'format').map((e) => e.ref));

  it('prefix 2 blocks target v1 (rollbackMissing [v2]) while forward stays valid', () => {
    for (let prefix = 1; prefix <= 3; prefix++) {
      const a = undo(ledgerFor(['v1'], steps.slice(0, prefix)), 2);
      expect(missing(a, 'block')).toEqual(prefix >= 2 ? ['v2'] : []);
      expect(missing(a, 'info')).toEqual([]);
    }
    const a = undo(ledgerFor(['v1'], steps.slice(0, 2)), 2);
    const r = a.reasons.find((x) => x.rule === 'R2-format')!;
    expect(r.deploymentId).toBe('checkout#3'); // first producer
    expect(r.issueKey).toBe('CHECKOUT-3');
    expect(r.title).toBe('checkout#1 cannot read v2 (a saved data format), which checkout#3 started saving');
  });

  it('the alternative target [v1, v2] never blocks', () => {
    for (let prefix = 1; prefix <= 3; prefix++) {
      expect(missing(undo(ledgerFor(['v1', 'v2'], steps.slice(0, prefix)), 2), 'block')).toEqual([]);
    }
  });

  it('moving the write earlier induces the forward info (forwardMissing [v2])', () => {
    const rotated = [...steps.slice(1), ...steps.slice(0, 1)];
    const a = undo(ledgerFor(['v1'], rotated.slice(0, 1)), 2);
    expect(missing(a, 'info')).toEqual(['v2']);
    expect(a.reasons.find((r) => r.severity === 'info')!.title).toMatch(/running now\) already cannot read v2/);
  });

  it('removing the write gives no block', () => {
    const a = undo(ledgerFor(['v1'], [steps[0]!, steps[2]!]), 2);
    expect(a.verdict).toBe('SAFE');
  });

  it('an undeclared target reader with declared writes gives UNKNOWN', () => {
    const l = ledgerFor(['v1'], steps);
    delete (l[0] as { formats?: FormatDeclaration }).formats;
    const a = undo(l, 2);
    expect(a.verdict).toBe('UNKNOWN');
    expect(a.reasons[0]!.title).toMatch(/never declared which saved-data formats it can read/);
  });

  it('initial incompatibility: the target cannot read what an earlier deploy wrote', () => {
    const l = [dep(svc, 1, { formats: { reads: ['v1'], writes: ['v1'] } }), dep(svc, 2, { formats: { reads: ['v2'], writes: [] } }), dep(svc, 3, { formats: { reads: ['v1', 'v2'], writes: [] } })];
    const a = undo(l, 3);
    expect(a.verdict).toBe('UNSAFE');
    expect(a.reasons[0]!.deploymentId).toBe('checkout#1');
    expect(a.reasons[0]!.title).toMatch(/which checkout#1 already saved before it/);
  });

  it('blank owner: a producer with no issue keys gives a reason without issueKey', () => {
    const l = [dep(svc, 1, { formats: { reads: ['a'], writes: ['a'] } }), dep(svc, 2, { issueKeys: [], formats: { reads: ['a', 'b'], writes: ['b'] } })];
    const a = undo(l, 2);
    expect(a.reasons[0]!.issueKey).toBeUndefined();
    expect(a.paths.at(-1)!.steps[0]!.text).toBe('Ship a fix on top of checkout#2');
  });

  it('repeated formats and two writers: one reason, witnessed by the lowest-seq reverted writer', () => {
    const f = { reads: ['o.v1', 'o.v2'], writes: ['o.v2', 'o.v2'] };
    const l = [dep(svc, 1, { formats: { reads: ['o.v1'], writes: ['o.v1'] } }), dep(svc, 2, { formats: f }), dep(svc, 3, { formats: { reads: ['o.v1', 'o.v2'], writes: ['o.v2'] } })];
    const a = undo(l, 2);
    expect(a.reasons.filter((r) => r.rule === 'R2-format')).toHaveLength(1);
    expect(a.reasons[0]!.deploymentId).toBe('checkout#2');
    expect(a.reasons[0]!.title).toBe('checkout#1 cannot read o.v2 (version 2 of saved o records), which checkout#2 started saving');
  });

  it('no declarations anywhere: rule skipped with an assumption', () => {
    const a = undo([dep(svc, 1), dep(svc, 2)], 2);
    expect(a.verdict).toBe('SAFE');
    expect(a.assumptions).toContain(NO_FORMATS_ASSUMPTION);
  });

  it('target formats null is UNKNOWN when anything was written', () => {
    const l = [dep(svc, 1, { formats: null }), dep(svc, 2, { formats: { reads: ['a'], writes: ['a'] } })];
    expect(undo(l, 2).verdict).toBe('UNKNOWN');
  });

  it('a reverted deploy that leaves formats undeclared while other deploys declare them is UNKNOWN', () => {
    const l = [dep(svc, 1, { formats: { reads: ['a'], writes: ['a'] } }), dep(svc, 2)];
    const a = undo(l, 2);
    expect(a.verdict).toBe('UNKNOWN');
    expect(a.reasons.map((r) => [r.severity, r.rule, r.title])).toEqual([
      ['unknown', 'R0-input', 'checkout#2 did not declare its saved-data formats; other checkout deploys do, so format safety is unknown'],
    ]);
  });

  it('undeclared formats only become an assumption when no deploy of the service declares any (other services do not count)', () => {
    const l = [dep(svc, 1), dep(svc, 2), dep('billing', 3, { formats: { reads: ['a'], writes: ['a'] } })];
    const a = undo(l, 2);
    expect(a.verdict).toBe('SAFE');
    expect(a.assumptions).toContain(NO_FORMATS_ASSUMPTION);
  });
});

describe('R3-dependent', () => {
  it('another service relying on a reverted deploy blocks, owned by the dependent deploy', () => {
    const l = [dep(svc, 1), dep(svc, 2), dep('billing', 3, { dependsOn: [{ deploymentId: 'checkout#2', reason: 'reads v2' }] })];
    const a = undo(l, 2);
    expect(a.verdict).toBe('UNSAFE');
    expect(a.reasons[0]).toMatchObject({ rule: 'R3-dependent', deploymentId: 'billing#3', issueKey: 'BILLING-3' });
    expect(a.reasons[0]!.title).toBe('billing#3 relies on checkout#2 (reads v2); roll billing#3 back first or keep checkout#2');
  });

  it('a dependency on a deploy that is not reverted does not block; circular dependencies terminate', () => {
    const l = [
      dep(svc, 1, { dependsOn: [{ deploymentId: 'billing#3' }] }),
      dep(svc, 2),
      dep('billing', 3, { dependsOn: [{ deploymentId: 'checkout#1' }] }),
    ];
    expect(undo(l, 2).verdict).toBe('SAFE');
  });
});

describe('R4-flag and verdict lattice', () => {
  const drop = { migrations: [sql('db/9.sql', 'ALTER TABLE orders DROP COLUMN legacy_ref;')] };

  it('all blocks gated by a flag turned on in the window: PARTIAL with flag-off first', () => {
    const l = [dep(svc, 1), dep(svc, 2, { ...drop, flags: [{ key: 'new-flow', state: 'on', guards: ['CHECKOUT-2'] }] })];
    const a = undo(l, 2);
    expect(a.verdict).toBe('PARTIAL');
    expect(a.reasons[0]!.mitigableByFlag).toBe('new-flow');
    expect(a.paths.map((p) => [p.kind, p.verdict])).toEqual([
      ['flag-off', 'PARTIAL'],
      ['fix-forward', 'SAFE'],
    ]);
    expect(a.paths[0]!.steps.map((s) => s.action)).toEqual(['flag-off', 'hold']);
  });

  it('a flag turned off later in the window does not mitigate', () => {
    const l = [
      dep(svc, 1),
      dep(svc, 2, { ...drop, flags: [{ key: 'new-flow', state: 'on', guards: ['CHECKOUT-2'] }] }),
      dep(svc, 3, { flags: [{ key: 'new-flow', state: 'off', guards: [] }] }),
    ];
    expect(undo(l, 2).verdict).toBe('UNSAFE');
  });

  it('a flag that guards a different issue does not mitigate', () => {
    const l = [dep(svc, 1), dep(svc, 2, { ...drop, flags: [{ key: 'f', state: 'on', guards: ['OTHER-1'] }] })];
    expect(undo(l, 2).verdict).toBe('UNSAFE');
  });

  it('missing evidence is never hidden behind a flag: mitigable block + unknown is UNKNOWN', () => {
    const l = [
      dep(svc, 1),
      dep(svc, 2, { ...drop, flags: [{ key: 'f', state: 'on', guards: ['CHECKOUT-2'] }] }),
      dep(svc, 3, { migrations: null }),
    ];
    expect(undo(l, 2).verdict).toBe('UNKNOWN');
  });
});

describe('R5-config', () => {
  it.each([
    [{ key: 'MODE', change: 'removed' }, 'checkout#2 removed the config setting MODE, which checkout#1 still reads'],
    [{ key: 'MODE', change: 'renamed', to: 'MODE2' }, 'checkout#2 renamed the config setting MODE to MODE2; checkout#1 still reads MODE'],
    [{ key: 'MODE', change: 'changed', incompatible: true }, 'checkout#2 changed the config setting MODE to a value checkout#1 does not understand'],
  ] as const)('%o blocks', (c, title) => {
    const a = undo([dep(svc, 1), dep(svc, 2, { config: [c] as Deployment['config'] })], 2);
    expect(a.verdict).toBe('UNSAFE');
    expect(a.reasons[0]).toMatchObject({ rule: 'R5-config', severity: 'block', title, issueKey: 'CHECKOUT-2' });
    expect(a.reasons[0]!.evidence).toEqual([{ kind: 'config', ref: 'MODE' }]);
  });

  it('added and compatible changes do not block', () => {
    const a = undo([dep(svc, 1), dep(svc, 2, { config: [{ key: 'A', change: 'added' }, { key: 'B', change: 'changed' }, { key: 'C', change: 'changed', incompatible: false }] })], 2);
    expect(a.verdict).toBe('SAFE');
  });

  it('undefined config is UNKNOWN when other deploys declare config, an assumption when none do; null is UNKNOWN', () => {
    const d2 = dep(svc, 2);
    delete d2.config;
    const gap = undo([dep(svc, 1), d2], 2);
    expect(gap.verdict).toBe('UNKNOWN');
    expect(gap.reasons[0]!.title).toBe('checkout#2 did not declare its config changes; other checkout deploys do, so config safety is unknown');
    const d1 = dep(svc, 1);
    delete d1.config;
    const none = undo([d1, d2], 2);
    expect(none.verdict).toBe('SAFE');
    expect(none.assumptions).toContain('Config changes not declared for checkout#2.');
    expect(undo([dep(svc, 1), dep(svc, 2, { config: null })], 2).verdict).toBe('UNKNOWN');
  });

  it('R4 flag mitigation applies to R5', () => {
    const a = undo([dep(svc, 1), dep(svc, 2, { config: [{ key: 'M', change: 'removed' }], flags: [{ key: 'f', state: 'on', guards: ['CHECKOUT-2'] }] })], 2);
    expect(a.verdict).toBe('PARTIAL');
    expect(a.reasons[0]!.mitigableByFlag).toBe('f');
  });
});

describe('R6-irreversible', () => {
  const op = (kind: string, issueKey?: string) => ({
    irreversibleOps: [{ id: 'op1', kind, description: 'Emailed every customer.', ...(issueKey ? { issueKey } : {}) }] as Deployment['irreversibleOps'],
  });

  it('every declared one-way operation blocks, titled "<description> cannot be undone by redeploying"', () => {
    const a = undo([dep(svc, 1), dep(svc, 2, op('notification-sent', 'MAIL-5'))], 2);
    expect(a.verdict).toBe('UNSAFE');
    expect(a.reasons[0]).toMatchObject({
      rule: 'R6-irreversible',
      severity: 'block',
      issueKey: 'MAIL-5',
      title: 'Emailed every customer cannot be undone by redeploying',
      evidence: [{ kind: 'irreversible', ref: 'op1' }],
    });
  });

  it('falls back to the deploy owner when the op has no issue key', () => {
    expect(undo([dep(svc, 1), dep(svc, 2, op('other'))], 2).reasons[0]!.issueKey).toBe('CHECKOUT-2');
  });

  it.each(['data-backfill', 'notification-sent', 'other'])('%s is flag-mitigable only when a flag guards its issue', (kind) => {
    const flag = { flags: [{ key: 'f', state: 'on' as const, guards: ['CHECKOUT-2'] }] };
    expect(undo([dep(svc, 1), dep(svc, 2, { ...op(kind), ...flag })], 2).verdict).toBe('PARTIAL');
    expect(undo([dep(svc, 1), dep(svc, 2, op(kind))], 2).verdict).toBe('UNSAFE');
  });

  it.each(['data-delete', 'external-contract'])('%s is never flag-mitigable', (kind) => {
    const flag = { flags: [{ key: 'f', state: 'on' as const, guards: ['CHECKOUT-2'] }] };
    const a = undo([dep(svc, 1), dep(svc, 2, { ...op(kind), ...flag })], 2);
    expect(a.verdict).toBe('UNSAFE');
    expect(a.reasons[0]!.mitigableByFlag).toBeUndefined();
  });

  it('ops before the target do not block', () => {
    expect(undo([dep(svc, 1, op('data-delete')), dep(svc, 2)], 2).verdict).toBe('SAFE');
  });
});

describe('paths', () => {
  const bad = { migrations: [sql('db/1.sql', 'DROP TABLE orders;')] };

  it('SAFE: rollback first, fix-forward last', () => {
    const a = undo([dep(svc, 1), dep(svc, 2)], 2);
    expect(a.paths.map((p) => p.kind)).toEqual(['rollback', 'fix-forward']);
    expect(a.paths[0]).toMatchObject({ verdict: 'SAFE', targetDeploymentId: 'checkout#1' });
  });

  it('partial rollback: scans from the newest, then undoes as much as stays SAFE', () => {
    const l = [dep(svc, 1), dep(svc, 2, bad), dep(svc, 3), dep(svc, 4), dep(svc, 5)];
    const a = undo(l, 2);
    expect(a.verdict).toBe('UNSAFE');
    const p = a.paths.find((x) => x.kind === 'partial-rollback')!;
    expect(p.targetDeploymentId).toBe('checkout#2');
    expect(p.steps[0]!.text).toBe('Redeploy checkout#2 (undoes only checkout#3, checkout#4, checkout#5)');
    expect(p.why).toMatch(/does not undo checkout#2 itself/);
  });

  it('partial rollback skips an UNSAFE newest undo and takes the first SAFE one behind it', () => {
    // undoing #4 alone breaks (#3 cannot read what #4 wrote), but undoing #3+#4 returns to #2 which reads it
    const l = [
      dep(svc, 1),
      dep(svc, 2, { ...bad, formats: { reads: ['a', 'b'], writes: [] } }),
      dep(svc, 3, { formats: { reads: ['a'], writes: [] } }),
      dep(svc, 4, { formats: { reads: ['a', 'b'], writes: ['b'] } }),
    ];
    const a = undo(l, 2);
    expect(a.paths.find((x) => x.kind === 'partial-rollback')?.targetDeploymentId).toBe('checkout#2');
  });

  it('no partial path when nothing later is SAFE to undo; fix-forward lists block owners', () => {
    const l = [dep(svc, 1), dep(svc, 2, bad), dep(svc, 3, bad)];
    const a = undo(l, 2);
    expect(a.paths.map((p) => p.kind)).toEqual(['fix-forward']);
    expect(a.paths[0]!.steps[0]!.text).toBe('Ship a fix on top of checkout#3; owners: CHECKOUT-2, CHECKOUT-3');
  });

  it('fix-forward is always last; limitations and fixed assumptions are always present', () => {
    for (const s of [1, 2, 3]) {
      const a = undo([dep(svc, 1), dep(svc, 2, bad), dep(svc, 3)], s);
      expect(a.paths.at(-1)!.kind).toBe('fix-forward');
      expect(a.limitations).toEqual([...LIMITATIONS]);
      for (const x of FIXED_ASSUMPTIONS) expect(a.assumptions).toContain(x);
    }
  });
});

describe('reason ordering', () => {
  it('block, unknown, info; then deploy time; then deploy id', () => {
    const l = [
      dep(svc, 1, { migrations: null }),
      dep(svc, 2, { migrations: null }),
      dep(svc, 3, { migrations: [sql('a.sql', 'DROP TABLE t;')] }),
      dep('billing', 4, { dependsOn: [{ deploymentId: 'checkout#2' }] }),
    ];
    const a = undo(l, 2);
    expect(a.reasons.map((r) => `${r.severity}:${r.deploymentId}`)).toEqual([
      'block:checkout#3',
      'block:billing#4',
      'unknown:checkout#2',
      'info:checkout#1',
    ]);
  });
});
