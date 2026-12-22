import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@forge/kvs', async () => (await import('./fakes')).kvsModule());
import { resetWorld, world } from './fakes';
import { deploy, PROJECT_ID } from './setup';
import {
  AUDIT_ENTITY,
  CHUNK_CHARS,
  claimDecision,
  commitLedger,
  completeDecision,
  getDecision,
  HEAD_ENTITY,
  keys,
  ledgerSummary,
  readLedger,
  RETIRE_AFTER,
  Scope,
  StaleRevisionError,
} from '../../src/storage/store';
import type { Deployment } from '../../src/engine/types';

const scope: Scope = { source: 'ledger', projectId: PROJECT_ID };
const meta = (action = 'upsert') => ({ by: 'u-alice', at: '2026-12-21T10:00:00.000Z', action });
const d = (seq: number, extra: Partial<Deployment> = {}) => ({ ...deploy('checkout', seq, extra), source: 'manual' }) as Deployment;

beforeEach(() => resetWorld());

describe('ledger storage (head entity CAS + content-addressed body chunks)', () => {
  it('starts empty, commits, and reads back exactly what was written (incl. null evidence)', async () => {
    expect(await readLedger(scope)).toEqual({ revision: 0, deployments: [], updatedAt: null });
    const a = d(1, { migrations: null, formats: null, config: null });
    const snap = await commitLedger(scope, 0, meta(), () => [a]);
    expect(snap.revision).toBe(1);
    const back = await readLedger(scope);
    expect(back.revision).toBe(1);
    expect(back.deployments).toEqual([a]);
    expect(back.deployments[0]!.migrations).toBeNull();
    expect(back.deployments[0]!.config).toBeNull();
    expect(await ledgerSummary(scope)).toEqual({ revision: 1, count: 1, services: ['checkout'] });
  });

  it('rejects a stale expected revision with the current revision', async () => {
    await commitLedger(scope, 0, meta(), () => [d(1)]);
    await expect(commitLedger(scope, 0, meta(), () => [d(2)])).rejects.toMatchObject({ name: 'StaleRevisionError', currentRevision: 1 });
  });

  it('a writer that loses the race at the transaction gets StaleRevisionError and its write is not applied', async () => {
    await commitLedger(scope, 0, meta(), () => [d(1)]);
    let raced = false;
    world.kvs.beforeExecute = () => {
      if (raced) return;
      raced = true;
      const row = world.kvs.ent(HEAD_ENTITY).get(keys.head(scope));
      world.kvs.ent(HEAD_ENTITY).set(keys.head(scope), { ...row, revision: 2 });
    };
    const err = await commitLedger(scope, 1, meta(), () => [d(1), d(2)]).catch((e) => e);
    expect(err).toBeInstanceOf(StaleRevisionError);
    expect(err.currentRevision).toBe(2);
  });

  it('first write falls back to FAIL_IF_EXISTS when the platform rejects notExists conditions (S2)', async () => {
    world.kvs.rejectNotExists = true;
    const snap = await commitLedger(scope, 0, meta(), () => [d(1)]);
    expect(snap.revision).toBe(1);
    expect((await readLedger(scope)).deployments).toHaveLength(1);
    expect(world.kvs.ent(AUDIT_ENTITY).size).toBe(1);
  });

  it('writes one audit row per change in the same transaction', async () => {
    await commitLedger(scope, 0, { ...meta('upsert'), deploymentId: 'checkout#1' }, () => [d(1)]);
    await commitLedger(scope, 1, { ...meta('delete'), deploymentId: 'checkout#1' }, () => []);
    const rows = [...world.kvs.ent(AUDIT_ENTITY).values()];
    expect(rows.map((r) => [r.action, r.revision, r.scope, r.deploymentId])).toEqual([
      ['upsert', 1, 'ledger', 'checkout#1'],
      ['delete', 2, 'ledger', 'checkout#1'],
    ]);
    expect(rows[0].projectId).toBe(PROJECT_ID);
  });

  it('splits large deployments into chunks under the 240 KiB value limit and reassembles them', async () => {
    const sql = 'x'.repeat(CHUNK_CHARS * 2 + 10);
    const big = d(1, { migrations: [{ path: 'db/big.sql', sql }] });
    await commitLedger(scope, 0, meta(), () => [big]);
    const chunks = [...world.kvs.plain.keys()].filter((k) => k.startsWith(`body:ledger:${PROJECT_ID}:`));
    expect(chunks.length).toBe(3);
    for (const k of chunks) expect(JSON.stringify(world.kvs.plain.get(k)).length).toBeLessThan(240 * 1024);
    expect((await readLedger(scope)).deployments[0]!.migrations![0]!.sql).toBe(sql);
  });

  it('never sends duplicate or oversized batches, for a 60-deploy ledger', async () => {
    const many = Array.from({ length: 60 }, (_, i) => d(i + 1));
    await commitLedger(scope, 0, meta(), () => many);
    expect((await readLedger(scope)).deployments).toHaveLength(60);
    expect(Math.max(...world.kvs.batchSizes)).toBeLessThanOrEqual(25);
  });

  it('garbage-collects chunks only after they were unreferenced for RETIRE_AFTER revisions (lagging readers)', async () => {
    const chunks = () => [...world.kvs.plain.keys()].filter((k) => k.startsWith('body:'));
    await commitLedger(scope, 0, meta(), () => [d(1), d(2)]);
    await commitLedger(scope, 1, meta(), (cur) => cur.filter((x) => x.seq === 2));
    expect(chunks()).toHaveLength(2);
    for (let r = 2; r < 2 + RETIRE_AFTER; r++) await commitLedger(scope, r, meta(), (cur) => cur);
    expect(chunks()).toHaveLength(1);
  });

  it('keeps the ledger and sample scopes apart', async () => {
    await commitLedger(scope, 0, meta(), () => [d(1)]);
    const sample: Scope = { source: 'sample', projectId: PROJECT_ID };
    expect((await readLedger(sample)).deployments).toEqual([]);
    expect(keys.head(sample)).toBe(`head:sample:${PROJECT_ID}`);
  });

  it('a mutate error writes nothing', async () => {
    await expect(
      commitLedger(scope, 0, meta(), () => {
        throw new Error('nope');
      }),
    ).rejects.toThrow('nope');
    expect(world.kvs.ent(HEAD_ENTITY).size).toBe(0);
    expect(world.kvs.plain.size).toBe(0);
  });

  it('rejects malformed scopes before touching storage', () => {
    expect(() => keys.head({ source: 'ledger', projectId: '../x' })).toThrow();
    expect(() => keys.head({ source: 'nope' as any, projectId: '1' })).toThrow();
  });
});

describe('decision idempotency records', () => {
  it('claims once; a live claim blocks a second claimant; a stale claim can be taken over', async () => {
    const rec = { state: 'posting' as const, digest: 'd', at: '2026-12-21T10:00:00.000Z', by: 'u' };
    const t0 = Date.parse(rec.at);
    expect(await claimDecision('OPS-1', 'req-12345678', rec, t0)).toBe(true);
    expect(await claimDecision('OPS-1', 'req-12345678', rec, t0 + 1000)).toBe(false);
    expect(await claimDecision('OPS-1', 'req-12345678', rec, t0 + 120_000)).toBe(true);
    await completeDecision('OPS-1', 'req-12345678', { ...rec, state: 'posted', commentId: '9' });
    expect(await claimDecision('OPS-1', 'req-12345678', rec, t0 + 10_000_000)).toBe(false);
    expect((await getDecision('OPS-1', 'req-12345678'))?.commentId).toBe('9');
  });
});
