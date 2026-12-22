// revision ("revision 2 -> 1"). The fake KVS simulates read lag on by-key reads (entity and plain separately).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@forge/api', async () => (await import('./fakes')).apiModule());
vi.mock('@forge/kvs', async () => (await import('./fakes')).kvsModule());
vi.mock('@forge/resolver', async () => (await import('./fakes')).resolverModule());
vi.mock('../../src/engine', async () => (await import('./fakeEngine')).engineModule());
import { resetWorld, world } from './fakes';
import { ctx, deploy } from './setup';
import { invoke } from '../../src/resolvers';
import { __setReadWait, MONOTONIC_RETRIES, RETIRE_AFTER } from '../../src/storage/store';

let spies: ReturnType<typeof vi.spyOn>[] = [];
const waits: number[] = [];
beforeEach(() => {
  resetWorld();
  waits.length = 0;
  __setReadWait(async (ms) => {
    waits.push(ms);
  });
  spies = [vi.spyOn(console, 'error').mockImplementation(() => {}), vi.spyOn(console, 'warn').mockImplementation(() => {})];
});
afterEach(() => spies.forEach((s) => s.mockRestore()));

const call = (name: string, payload: unknown = {}) => invoke(name, payload, ctx()) as Promise<any>;

async function twoWrites(source: 'ledger' | 'sample') {
  const a = await call('upsertDeployment', { source, expectedRevision: 0, deployment: deploy('checkout', 1) });
  const b = await call('upsertDeployment', {
    source,
    expectedRevision: a.data.revision,
    deployment: deploy('checkout', 2, { migrations: [{ path: 'db/0042.sql', sql: 'ALTER TABLE orders DROP COLUMN legacy_ref;' }] }),
  });
  expect(b.ok).toBe(true);
  return b.data;
}

describe('read-after-write never goes backwards', () => {
  it('upsert and delete return the full new head (revision, deployments, horizons) so the UI needs no re-read', async () => {
    const head = await twoWrites('sample');
    expect(head).toMatchObject({ source: 'sample', revision: 2, count: 2, replaced: false });
    expect(head.deployments.map((d: any) => d.id)).toEqual(['checkout#1', 'checkout#2']);
    expect(head.horizons[0]).toMatchObject({ service: 'checkout', closedBy: { deploymentId: 'checkout#2' } });
    const del = await call('deleteDeployment', { source: 'sample', id: 'checkout#2', expectedRevision: 2 });
    expect(del.data).toMatchObject({ revision: 3, deleted: 'checkout#2' });
    expect(del.data.deployments.map((d: any) => d.id)).toEqual(['checkout#1']);
    expect(del.data.horizons).toHaveLength(1);
  });

  it('a lagging entity read is covered by the head copy written in the same transaction (no minRevision needed)', async () => {
    await twoWrites('sample');
    world.kvs.lagEntityReads = 10;
    const r = await call('listDeployments', { source: 'sample' });
    expect(r.data.revision).toBe(2);
    expect(r.data.deployments).toHaveLength(2);
    expect(r.data.stale).toBeUndefined();
  });

  it('when both copies lag, minRevision makes the read wait and re-read until it sees the write', async () => {
    await twoWrites('ledger');
    world.kvs.lagEntityReads = 2;
    world.kvs.lagPlainReads = 2;
    const r = await call('listDeployments', { minRevision: 2 });
    expect(r.data.revision).toBe(2);
    expect(r.data.stale).toBeUndefined();
    expect(waits.length).toBeGreaterThan(0);
  });

  it('if storage still lags after the retries, the older head is flagged stale (never silently lower) and stays readable', async () => {
    await twoWrites('sample');
    world.kvs.lagEntityReads = 100;
    world.kvs.lagPlainReads = 100;
    const r = await call('listDeployments', { source: 'sample', minRevision: 2 });
    expect(r.ok).toBe(true);
    expect(r.data).toMatchObject({ revision: 1, stale: true });
    expect(r.data.deployments).toHaveLength(1); // bodies of the older head were not garbage-collected yet
    expect(waits).toHaveLength(MONOTONIC_RETRIES);
    const a = await call('assess', { source: 'sample', service: 'checkout', undoDeploymentId: 'checkout#1', minRevision: 2 });
    expect(a.data.stale).toBe(true);
  });

  it('for every write in a sequence, an immediate read with minRevision returns at least that revision', async () => {
    let rev = 0;
    for (let seq = 1; seq <= 8; seq++) {
      const w = await call('upsertDeployment', { source: 'sample', expectedRevision: rev, deployment: deploy('checkout', seq) });
      rev = w.data.revision;
      world.kvs.lagEntityReads = seq % 3;
      world.kvs.lagPlainReads = seq % 2;
      const r = await call('listDeployments', { source: 'sample', minRevision: rev });
      expect(r.data.revision).toBeGreaterThanOrEqual(rev);
      expect(r.data.deployments).toHaveLength(seq);
      world.kvs.lagEntityReads = 0;
      world.kvs.lagPlainReads = 0;
    }
  });

  it('bodies are garbage-collected only after they have been unreferenced for a few revisions', async () => {
    await twoWrites('ledger');
    const bodies = () => [...world.kvs.plain.keys()].filter((k) => k.startsWith('body:ledger:')).length;
    let rev = 2;
    const edit = async (env: string) => {
      rev = (await call('upsertDeployment', { expectedRevision: rev, deployment: deploy('checkout', 1, { environment: env }) })).data.revision;
    };
    await edit('a');
    expect(bodies()).toBe(3); // old checkout#1 body retained
    for (const env of ['b', 'c', 'd', 'e', 'f', 'g', 'h']) await edit(env);
    // Steady state: the 2 live bodies plus at most RETIRE_AFTER retired ones.
    expect(bodies()).toBeLessThanOrEqual(2 + RETIRE_AFTER);
    expect((await call('listDeployments', {})).data.deployments.find((d: any) => d.id === 'checkout#1').environment).toBe('h');
  });

  it('rejects a malformed minRevision', async () => {
    expect((await call('listDeployments', { minRevision: -1 })).error.code).toBe('INVALID');
  });
});
