import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@forge/api', async () => (await import('./fakes')).apiModule());
vi.mock('@forge/kvs', async () => (await import('./fakes')).kvsModule());
vi.mock('../../src/engine', async () => (await import('./fakeEngine')).engineModule());
import { resetWorld, world } from './fakes';
import { deploy, logsOf, PROJECT_ID } from './setup';
import { ingest, MAX_BODY_BYTES } from '../../src/webtrigger/ingest';
import { rotateToken } from '../../src/storage/token';
import { getCiLast, readLedger } from '../../src/storage/store';
import { __setSleep } from '../../src/jira/client';

let token = '';
let spies: ReturnType<typeof vi.spyOn>[] = [];
beforeEach(async () => {
  resetWorld();
  __setSleep(async () => {});
  token = await rotateToken(PROJECT_ID, 'u-alice', 'x');
  spies = [vi.spyOn(console, 'log').mockImplementation(() => {}), vi.spyOn(console, 'error').mockImplementation(() => {})];
});
afterEach(() => spies.forEach((s) => s.mockRestore()));

const req = (body: unknown, opts: { auth?: string | null; project?: string; method?: string } = {}) => ({
  method: opts.method ?? 'POST',
  headers: opts.auth === null ? {} : { Authorization: [opts.auth ?? `Bearer ${token}`] },
  queryParameters: { project: [opts.project ?? 'OPS'] },
  body: typeof body === 'string' ? body : JSON.stringify(body),
  path: '/x',
});
const ledger = () => readLedger({ source: 'ledger', projectId: PROJECT_ID });

describe('ingest-deployment web trigger (static responses)', () => {
  it('201: appends one CI deploy (source ci) and records the outcome for CI setup', async () => {
    const r = await ingest(req(deploy('checkout', 1, { source: 'manual', migrations: null } as any)));
    expect(r).toEqual({ outputKey: 'created' });
    const l = await ledger();
    expect(l.deployments[0]).toMatchObject({ id: 'checkout#1', source: 'ci', recordedBy: 'ci', migrations: null });
    expect(await getCiLast(PROJECT_ID)).toMatchObject({ outcome: 'created', deploymentId: 'checkout#1', revision: 1 });
  });

  it('401 for a missing/wrong token and for an unknown project (no project-key oracle); nothing stored', async () => {
    const body = deploy('checkout', 1);
    expect(await ingest(req(body, { auth: null }))).toEqual({ outputKey: 'unauthorized' });
    expect(await ingest(req(body, { auth: 'Bearer nope' }))).toEqual({ outputKey: 'unauthorized' });
    expect(await ingest(req(body, { project: 'NOPE' }))).toEqual({ outputKey: 'unauthorized' });
    expect((await ledger()).deployments).toHaveLength(0);
    expect(await getCiLast(PROJECT_ID)).toBeUndefined();
  });

  it('400 for wrong method, missing project, non-JSON; 413 above 1 MiB', async () => {
    expect((await ingest(req({}, { method: 'GET' }))).outputKey).toBe('bad-request');
    expect((await ingest(req({}, { project: 'bad key' }))).outputKey).toBe('bad-request');
    expect((await ingest(req('{nope'))).outputKey).toBe('bad-request');
    expect((await ingest(req('[]'))).outputKey).toBe('bad-request');
    expect((await ingest(req('x'.repeat(MAX_BODY_BYTES + 1)))).outputKey).toBe('too-large');
  });

  it('400 invalid with the engine issues kept for admins; 409 on duplicate id or service+seq', async () => {
    expect((await ingest(req({ ...deploy('checkout', 1), seq: 'one' }))).outputKey).toBe('invalid');
    expect((await getCiLast(PROJECT_ID))?.issues?.[0]?.path).toContain('seq');
    expect((await ingest(req(deploy('checkout', 1)))).outputKey).toBe('created');
    expect((await ingest(req(deploy('checkout', 1)))).outputKey).toBe('conflict');
    expect((await ingest(req({ ...deploy('checkout', 1), id: 'other-id' }))).outputKey).toBe('conflict');
    expect((await ledger()).deployments).toHaveLength(1);
  });

  it('never logs the body or token; storage failures answer 500', async () => {
    await ingest(req(deploy('checkout', 1, { migrations: [{ path: 'a.sql', sql: 'DROP TABLE secret_customers;' }] })));
    world.kvs.failOn = (k) => k.startsWith('body:');
    expect((await ingest(req(deploy('checkout', 2)))).outputKey).toBe('server-error');
    const logs = logsOf(spies);
    expect(logs).not.toContain('secret_customers');
    expect(logs).not.toContain(token);
    expect(logs).toContain('outcome=created');
  });
});
