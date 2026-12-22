import { describe, expect, it } from 'vitest';
import { LIMITS, sampleLedger, validateDeployment, validateLedger } from '../../src/engine';
import { dep } from './helpers';

const good = () => JSON.parse(JSON.stringify(dep('checkout', 10))) as Record<string, unknown>;
const fails = (input: unknown, pathPrefix: string): void => {
  const r = validateDeployment(input);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.issues.some((i) => i.path.startsWith(pathPrefix))).toBe(true);
};

describe('validateDeployment', () => {
  it('accepts every sample deploy and returns a clean copy', () => {
    for (const d of sampleLedger()) {
      const r = validateDeployment(d);
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.value).toEqual(d);
        expect(r.value).not.toBe(d);
      }
    }
  });

  it('keeps the three evidence states: [] declared none, entries, null not known', () => {
    for (const v of [[], null]) {
      const r = validateDeployment({ ...good(), migrations: v, formats: v === null ? null : { reads: [], writes: [] }, config: v });
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.value.migrations).toEqual(v);
        expect(r.value.config).toEqual(v);
      }
    }
    const r = validateDeployment({ ...good(), config: undefined, formats: undefined });
    expect(r.ok && r.value.config === undefined && r.value.formats === undefined).toBe(true);
  });

  it('rejects non-objects and unknown fields', () => {
    fails(null, '(root)');
    fails([], '(root)');
    fails({ ...good(), surprise: 1 }, 'surprise');
    fails({ ...good(), formats: { reads: [], writes: [], extra: [] } }, 'formats.extra');
  });

  it('rejects bad ids, services, seqs, times and keys', () => {
    fails({ ...good(), id: 'has space' }, 'id');
    fails({ ...good(), id: 'x'.repeat(65) }, 'id');
    fails({ ...good(), service: 'Checkout' }, 'service');
    fails({ ...good(), seq: 1.5 }, 'seq');
    fails({ ...good(), seq: -1 }, 'seq');
    fails({ ...good(), deployedAt: '2026-02-30T00:00:00Z' }, 'deployedAt');
    fails({ ...good(), deployedAt: '2026-12-18 09:00' }, 'deployedAt');
    fails({ ...good(), issueKeys: ['pay-21'] }, 'issueKeys[0]');
    fails({ ...good(), issueKeys: ['PAY-0'] }, 'issueKeys[0]');
    fails({ ...good(), issueKeys: ['PAY-1', 'PAY-1'] }, 'issueKeys[1]');
    fails({ ...good(), source: 'webhook' }, 'source');
    fails({ ...good(), flags: [{ key: 'f', state: 'maybe', guards: [] }] }, 'flags[0].state');
    fails({ ...good(), flags: [{ key: 'bad key', state: 'on', guards: [] }] }, 'flags[0].key');
    fails({ ...good(), dependsOn: [{ deploymentId: 'checkout#10' }] }, 'dependsOn[0].deploymentId');
    fails({ ...good(), migrations: [{ path: 'a.sql', sql: 1 }] }, 'migrations[0].sql');
    fails({ ...good(), migrations: [{ path: 'a.sql', sql: '' }, { path: 'a.sql', sql: '' }] }, 'migrations[1].path');
    fails({ ...good(), environment: 'prod\n' }, 'environment');
  });

  it('validates config changes', () => {
    fails({ ...good(), config: [{ key: 'A', change: 'deleted' }] }, 'config[0].change');
    fails({ ...good(), config: [{ key: 'A', change: 'renamed' }] }, 'config[0].to');
    fails({ ...good(), config: [{ key: 'A', change: 'removed', to: 'B' }] }, 'config[0].to');
    fails({ ...good(), config: [{ key: 'A', change: 'added', incompatible: true }] }, 'config[0].incompatible');
    fails({ ...good(), config: [{ key: 'A', change: 'changed', incompatible: 'yes' }] }, 'config[0].incompatible');
    fails({ ...good(), config: [{ key: 'A', change: 'added' }, { key: 'A', change: 'removed' }] }, 'config[1].key');
    fails({ ...good(), config: 'none' }, 'config');
    const ok = validateDeployment({ ...good(), config: [{ key: 'A', change: 'renamed', to: 'B' }, { key: 'C', change: 'changed', incompatible: true }] });
    expect(ok.ok).toBe(true);
  });

  it('validates one-way operations', () => {
    const op = { id: 'backfill', kind: 'data-backfill', description: 'Backfilled totals' };
    expect(validateDeployment({ ...good(), irreversibleOps: [op] }).ok).toBe(true);
    fails({ ...good(), irreversibleOps: [{ ...op, kind: 'oops' }] }, 'irreversibleOps[0].kind');
    fails({ ...good(), irreversibleOps: [{ ...op, description: '' }] }, 'irreversibleOps[0].description');
    fails({ ...good(), irreversibleOps: [{ ...op, issueKey: 'nope' }] }, 'irreversibleOps[0].issueKey');
    fails({ ...good(), irreversibleOps: [op, op] }, 'irreversibleOps[1].id');
    fails({ ...good(), irreversibleOps: null }, 'irreversibleOps');
  });

  describe('rejects every LIMITS overflow', () => {
    const keys = (n: number) => Array.from({ length: n }, (_, i) => `PAY-${i + 1}`);
    it.each([
      ['issueKeys', () => ({ issueKeys: keys(LIMITS.issueKeysPerDeploy + 1) })],
      ['migrations', () => ({ migrations: Array.from({ length: LIMITS.migrationsPerDeploy + 1 }, (_, i) => ({ path: `${i}.sql`, sql: '' })) })],
      ['migrations[0].sql', () => ({ migrations: [{ path: 'a.sql', sql: 'x'.repeat(LIMITS.migrationBytes + 1) }] })],
      ['migrations[0].sql', () => ({ migrations: [{ path: 'a.sql', sql: 'é'.repeat(LIMITS.migrationBytes / 2 + 1) }] })],
      ['flags', () => ({ flags: Array.from({ length: LIMITS.flagsPerDeploy + 1 }, (_, i) => ({ key: `f${i}`, state: 'on', guards: [] })) })],
      ['formats.reads', () => ({ formats: { reads: Array.from({ length: LIMITS.formatsPerSide + 1 }, (_, i) => `f.v${i}`), writes: [] } })],
      ['formats.writes', () => ({ formats: { reads: [], writes: Array.from({ length: LIMITS.formatsPerSide + 1 }, (_, i) => `f.v${i}`) } })],
      ['dependsOn', () => ({ dependsOn: Array.from({ length: LIMITS.dependsOnPerDeploy + 1 }, (_, i) => ({ deploymentId: `x#${i}` })) })],
      ['config', () => ({ config: Array.from({ length: LIMITS.configChangesPerDeploy + 1 }, (_, i) => ({ key: `K${i}`, change: 'added' })) })],
      ['irreversibleOps', () => ({ irreversibleOps: Array.from({ length: LIMITS.irreversibleOpsPerDeploy + 1 }, (_, i) => ({ id: `o${i}`, kind: 'other', description: 'x' })) })],
    ])('%s', (path, over) => {
      fails({ ...good(), ...over() }, path);
    });

    it('accepts exactly the limit', () => {
      expect(validateDeployment({ ...good(), issueKeys: keys(LIMITS.issueKeysPerDeploy) }).ok).toBe(true);
      expect(validateDeployment({ ...good(), migrations: [{ path: 'a.sql', sql: 'x'.repeat(LIMITS.migrationBytes) }] }).ok).toBe(true);
    });
  });
});

describe('validateLedger', () => {
  it('accepts the sample', () => {
    expect(validateLedger(sampleLedger()).ok).toBe(true);
  });

  it('rejects duplicate ids and duplicate (service, seq)', () => {
    const a = dep('checkout', 1);
    const r1 = validateLedger([a, { ...dep('checkout', 2), id: a.id }]);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.issues[0]!.message).toMatch(/Duplicate deployment id/);
    const r2 = validateLedger([a, { ...dep('checkout', 1), id: 'other' }]);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.issues[0]!.path).toBe('[1].seq');
  });

  it('rejects more than LIMITS.deploymentsPerLedger deploys and non-lists', () => {
    const many = Array.from({ length: LIMITS.deploymentsPerLedger + 1 }, (_, i) => dep('svc', i + 1));
    expect(validateLedger(many).ok).toBe(false);
    expect(validateLedger(many.slice(0, LIMITS.deploymentsPerLedger)).ok).toBe(true);
    expect(validateLedger({}).ok).toBe(false);
  });

  it('reports the index of a bad deploy', () => {
    const r = validateLedger([dep('checkout', 1), { ...dep('checkout', 2), seq: 'two' }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues[0]!.path).toBe('[1].seq');
  });
});
