import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import {
  VERDICT_RANK,
  assess,
  undoHorizon,
  verdictOf,
  type Deployment,
  type IrreversibleOp,
  type MigrationFile,
  type Verdict,
} from '../../src/engine';
import { dep } from './helpers';

const RUNS = { numRuns: 250 };
const SVC = 'checkout';

const STATEMENTS = [
  'CREATE TABLE t_new (id int);',
  'CREATE INDEX i_a ON orders (a);',
  'ALTER TABLE orders ADD COLUMN c_new text NULL;',
  'UPDATE orders SET c_new = 1;',
  "UPDATE orders SET status = 'x';",
  '-- undo-horizon: expand-only\nUPDATE orders SET status = 2;',
  'ALTER TABLE orders RENAME COLUMN a TO b;',
  'ALTER TABLE orders DROP COLUMN legacy;',
  'ALTER TABLE orders DROP COLUMN c_new;',
  'DELETE FROM orders WHERE id < 10;',
  'CALL p();',
  "COMMENT ON TABLE orders IS 'a;b';",
  'DO $$ BEGIN PERFORM 1; END $$;',
];
const FORMATS = ['o.v1', 'o.v2', 'o.v3'];
const BREAKING = [
  'ALTER TABLE orders DROP COLUMN zz;',
  'DROP TABLE zz_old;',
  'TRUNCATE zz;',
  'ALTER TABLE orders RENAME COLUMN zz TO yy;',
  'ALTER TABLE orders ALTER COLUMN zz TYPE bigint;',
  'ALTER TABLE orders ADD CONSTRAINT c UNIQUE (zz);',
];

const migFile = fc
  .array(fc.constantFrom(...STATEMENTS), { minLength: 0, maxLength: 3 })
  .map((ss): MigrationFile => ({ path: 'db/m.sql', sql: ss.join('\n') }));

const formatsArb = fc.oneof(
  { weight: 1, arbitrary: fc.constant(undefined) },
  { weight: 1, arbitrary: fc.constant(null) },
  {
    weight: 4,
    arbitrary: fc.record({
      reads: fc.subarray(FORMATS, { minLength: 0 }),
      writes: fc.subarray(FORMATS, { minLength: 0, maxLength: 1 }),
    }),
  },
);

const configArb = fc.oneof(
  { weight: 1, arbitrary: fc.constant(undefined) },
  { weight: 1, arbitrary: fc.constant(null) },
  {
    weight: 4,
    arbitrary: fc.array(
      fc.record({ key: fc.constantFrom('A', 'B', 'C'), change: fc.constantFrom('added' as const, 'removed' as const, 'changed' as const) }),
      { maxLength: 2 },
    ),
  },
);

const opsArb = fc.option(
  fc.array(
    fc.record({
      id: fc.constantFrom('op1', 'op2'),
      kind: fc.constantFrom<IrreversibleOp['kind']>('data-backfill', 'data-delete', 'external-contract', 'notification-sent', 'other'),
      description: fc.constant('Did a thing'),
    }),
    { maxLength: 1 },
  ),
  { nil: undefined },
);

interface DeploySpec {
  migrations: MigrationFile[] | null;
  formats: Deployment['formats'];
  config: Deployment['config'];
  ops: IrreversibleOp[] | undefined;
  flag: boolean;
  flagOff: boolean;
}

const deploySpec: fc.Arbitrary<DeploySpec> = fc.record({
  migrations: fc.oneof({ weight: 1, arbitrary: fc.constant(null) }, { weight: 5, arbitrary: fc.array(migFile, { maxLength: 2 }) }),
  formats: formatsArb,
  config: configArb,
  ops: opsArb,
  flag: fc.boolean(),
  flagOff: fc.boolean(),
});

function build(specs: DeploySpec[], deps: number[]): Deployment[] {
  const out: Deployment[] = specs.map((s, i) => {
    const seq = 10 + i * 2;
    const d = dep(SVC, seq, {
      migrations: s.migrations,
      flags: s.flag ? [{ key: 'f', state: s.flagOff ? 'off' : 'on', guards: [`CHECKOUT-${seq - 2}`, `CHECKOUT-${seq}`] }] : [],
    });
    if (s.formats === undefined) delete d.formats;
    else d.formats = s.formats;
    if (s.config === undefined) delete d.config;
    else d.config = s.config;
    if (s.ops !== undefined) d.irreversibleOps = s.ops;
    return d;
  });
  deps.forEach((k, j) => {
    const target = out[k % out.length]!;
    out.push(dep('billing', target.seq + 1, { dependsOn: [{ deploymentId: target.id }] }));
    void j;
  });
  return out;
}

const world = fc
  .record({
    specs: fc.array(deploySpec, { minLength: 2, maxLength: 5 }),
    deps: fc.array(fc.nat(10), { maxLength: 2 }),
    pick: fc.nat(10),
  })
  .map(({ specs, deps, pick }) => {
    const ledger = build(specs, deps);
    const same = ledger.filter((d) => d.service === SVC);
    const undo = same[pick % same.length]!;
    return { ledger, undo };
  })
  // the billing deploys get distinct seqs per target; drop worlds where two depend on the same deploy
  .filter(({ ledger }) => new Set(ledger.map((d) => d.id)).size === ledger.length);

const run = (ledger: Deployment[], undoId: string) => assess(ledger, { service: SVC, undoDeploymentId: undoId });
const rank = (v: Verdict) => VERDICT_RANK[v];
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const reverted = (ledger: Deployment[], undo: Deployment) => ledger.filter((d) => d.service === SVC && d.seq >= undo.seq);

describe('properties', () => {
  it('SAFE is never returned when any reverted deploy has null evidence (migrations, formats or config)', () => {
    fc.assert(
      fc.property(world, fc.nat(10), fc.constantFrom('migrations', 'formats', 'config'), ({ ledger, undo }, k, field) => {
        const rs = reverted(ledger, undo);
        const victim = rs[k % rs.length]!;
        (victim as unknown as Record<string, unknown>)[field] = null;
        const a = run(ledger, undo.id);
        expect(['UNKNOWN', 'UNSAFE']).toContain(a.verdict);
        expect(a.paths.some((p) => p.kind === 'rollback')).toBe(false);
      }),
      RUNS,
    );
  });

  it('a reverted deploy that leaves formats or config undeclared is never SAFE when another deploy of the service declares them', () => {
    fc.assert(
      fc.property(world, fc.nat(10), fc.constantFrom('formats', 'config'), ({ ledger, undo }, k, field) => {
        const rs = reverted(ledger, undo);
        const victim = rs[k % rs.length]!;
        const others = ledger.filter((d) => d.service === SVC && d.id !== victim.id);
        fc.pre(others.some((d) => d[field] !== undefined && d[field] !== null));
        delete (victim as unknown as Record<string, unknown>)[field];
        const a = run(ledger, undo.id);
        expect(['UNKNOWN', 'UNSAFE']).toContain(a.verdict);
        if (a.targetDeploymentId) {
          expect(a.reasons.some((r) => r.rule === 'R0-input' && r.deploymentId === victim.id && r.severity === 'unknown')).toBe(true);
        }
      }),
      RUNS,
    );
  });

  it('a null target reader is never SAFE once any format is written', () => {
    fc.assert(
      fc.property(world, ({ ledger, undo }) => {
        const same = ledger.filter((d) => d.service === SVC).sort((a, b) => a.seq - b.seq);
        const target = same.filter((d) => d.seq < undo.seq).at(-1);
        fc.pre(target !== undefined);
        target!.formats = null;
        const last = same.at(-1)!;
        last.formats = { reads: ['o.v1'], writes: ['o.v1'] };
        expect(run(ledger, undo.id).verdict).not.toBe('SAFE');
      }),
      RUNS,
    );
  });

  it('adding a retained format the target cannot read never improves the verdict', () => {
    fc.assert(
      fc.property(world, fc.nat(10), ({ ledger, undo }, k) => {
        const before = run(ledger, undo.id).verdict;
        const rs = reverted(ledger, undo);
        const d = rs[k % rs.length]!;
        // only add to a deploy that already declares formats (declaring an undeclared one fills a gap, which is new evidence)
        fc.pre(d.formats !== null && d.formats !== undefined);
        d.formats = { reads: d.formats!.reads, writes: [...d.formats!.writes, 'zz.v9'] };
        expect(rank(run(ledger, undo.id).verdict)).toBeGreaterThanOrEqual(rank(before));
      }),
      RUNS,
    );
  });

  it('adding a contract or destroy statement never improves the verdict', () => {
    fc.assert(
      fc.property(world, fc.nat(10), fc.constantFrom(...BREAKING), ({ ledger, undo }, k, stmt) => {
        const before = run(ledger, undo.id).verdict;
        const rs = reverted(ledger, undo);
        const d = rs[k % rs.length]!;
        fc.pre(d.migrations !== null);
        d.migrations = [...d.migrations!, { path: 'db/zz_added.sql', sql: stmt }];
        const after = run(ledger, undo.id);
        expect(rank(after.verdict)).toBeGreaterThanOrEqual(rank(before));
        if (after.targetDeploymentId) expect(after.verdict).not.toBe('SAFE');
      }),
      RUNS,
    );
  });

  it('ledger permutation changes neither the assessment nor the digest', () => {
    fc.assert(
      fc.property(
        world.chain(({ ledger, undo }) => fc.shuffledSubarray(ledger, { minLength: ledger.length }).map((p) => ({ ledger, undo, p }))),
        ({ ledger, undo, p }) => {
          expect(run(p, undo.id)).toEqual(run(ledger, undo.id));
        },
      ),
      RUNS,
    );
  });

  it('assess is idempotent and does not mutate its input', () => {
    fc.assert(
      fc.property(world, ({ ledger, undo }) => {
        const snapshot = clone(ledger);
        const a = run(ledger, undo.id);
        const b = run(ledger, undo.id);
        expect(b).toEqual(a);
        expect(ledger).toEqual(snapshot);
      }),
      RUNS,
    );
  });

  it('verdict is derived from reasons and path invariants hold', () => {
    fc.assert(
      fc.property(world, ({ ledger, undo }) => {
        const a = run(ledger, undo.id);
        if (a.targetDeploymentId) expect(a.verdict).toBe(verdictOf(a.reasons));
        else expect(a.verdict).toBe('UNKNOWN');
        expect(a.paths.at(-1)!.kind).toBe('fix-forward');
        expect(a.paths.filter((p) => p.kind === 'fix-forward')).toHaveLength(1);
        expect(a.paths.some((p) => p.kind === 'rollback')).toBe(a.verdict === 'SAFE');
        if (a.verdict === 'SAFE') expect(a.reasons.every((r) => r.severity === 'info')).toBe(true);
        for (const p of a.paths) if (p.kind === 'partial-rollback') expect(p.verdict).toBe('SAFE');
        if (a.verdict === 'PARTIAL') expect(a.paths[0]!.kind).toBe('flag-off');
        for (const r of a.reasons) {
          expect(r.title.length).toBeGreaterThan(0);
          expect(r.title).not.toMatch(/undefined|\[object/);
        }
      }),
      RUNS,
    );
  });
});

describe('horizon properties', () => {
  const reach = (ledger: Deployment[]) => {
    const h = undoHorizon(ledger, SVC);
    const seqOf = (id: string) => ledger.find((d) => d.id === id)!.seq;
    return h.safeBackTo ? seqOf(h.safeBackTo) : seqOf(h.currentDeploymentId);
  };

  it('adding a one-way door never extends safeBackTo', () => {
    fc.assert(
      fc.property(
        world,
        fc.nat(10),
        fc.constantFrom<IrreversibleOp['kind']>('data-backfill', 'data-delete', 'external-contract', 'notification-sent', 'other'),
        ({ ledger }, k, kind) => {
          const before = reach(ledger);
          const same = ledger.filter((d) => d.service === SVC);
          const d = same[k % same.length]!;
          d.irreversibleOps = [...(d.irreversibleOps ?? []), { id: 'door', kind, description: 'One-way door' }];
          expect(reach(ledger)).toBeGreaterThanOrEqual(before);
        },
      ),
      RUNS,
    );
  });

  it('is permutation-invariant (including the digest)', () => {
    fc.assert(
      fc.property(
        world.chain(({ ledger }) => fc.shuffledSubarray(ledger, { minLength: ledger.length }).map((p) => ({ ledger, p }))),
        ({ ledger, p }) => {
          expect(undoHorizon(p, SVC)).toEqual(undoHorizon(ledger, SVC));
        },
      ),
      RUNS,
    );
  });

  it('perDeploy matches assess for every deploy (perDeploy[0] is the newest); safeBackTo/closedBy follow the scan', () => {
    fc.assert(
      fc.property(world, ({ ledger }) => {
        const h = undoHorizon(ledger, SVC);
        const same = ledger.filter((d) => d.service === SVC).sort((a, b) => b.seq - a.seq);
        expect(h.currentDeploymentId).toBe(same[0]!.id);
        expect(h.perDeploy.map((p) => p.deploymentId)).toEqual(same.map((d) => d.id));
        expect(h.perDeploy[0]!.verdict).toBe(run(ledger, same[0]!.id).verdict);
        h.perDeploy.forEach((p) => expect(p.verdict).toBe(run(ledger, p.deploymentId).verdict));
        const firstBad = h.perDeploy.findIndex((p) => p.verdict !== 'SAFE');
        expect(firstBad).toBeGreaterThanOrEqual(0); // the oldest deploy can never be undone
        expect(h.closedBy?.deploymentId).toBe(h.perDeploy[firstBad]!.deploymentId);
        expect(h.closedBy?.topReason).toBe(run(ledger, h.closedBy!.deploymentId).reasons[0]!.title);
        expect(h.safeBackTo).toBe(firstBad === 0 ? null : same[firstBad]!.id);
      }),
      RUNS,
    );
  });

  it('a null in any deploy keeps every undo that reverts it off SAFE', () => {
    fc.assert(
      fc.property(world, fc.nat(10), ({ ledger }, k) => {
        const same = ledger.filter((d) => d.service === SVC).sort((a, b) => b.seq - a.seq);
        const victim = same[k % same.length]!;
        victim.migrations = null;
        const h = undoHorizon(ledger, SVC);
        for (const p of h.perDeploy) {
          const d = same.find((x) => x.id === p.deploymentId)!;
          if (d.seq <= victim.seq) expect(p.verdict).not.toBe('SAFE');
        }
      }),
      RUNS,
    );
  });
});
