import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@forge/api', async () => (await import('./fakes')).apiModule());
vi.mock('@forge/kvs', async () => (await import('./fakes')).kvsModule());
vi.mock('@forge/resolver', async () => (await import('./fakes')).resolverModule());
vi.mock('../../src/engine', async () => (await import('./fakeEngine')).engineModule());
import { resetWorld, world } from './fakes';
import { ctx, deploy, logsOf, PROJECT_ID } from './setup';
import { buildResolver, HANDLERS, invoke } from '../../src/resolvers';
import { __setSleep } from '../../src/jira/client';

let spies: ReturnType<typeof vi.spyOn>[] = [];
beforeEach(() => {
  resetWorld();
  __setSleep(async () => {});
  spies = [vi.spyOn(console, 'error').mockImplementation(() => {}), vi.spyOn(console, 'warn').mockImplementation(() => {})];
});
afterEach(() => spies.forEach((s) => s.mockRestore()));

const call = (name: string, payload: unknown = {}, c: unknown = ctx()) => invoke(name, payload, c) as Promise<any>;
const upsert = (deployment: unknown, expectedRevision: number, source?: string) => call('upsertDeployment', { deployment, expectedRevision, source });

describe('resolver registry and envelope', () => {
  it('exposes exactly the SPEC function names and registers them all', () => {
    expect(Object.keys(HANDLERS).sort()).toEqual(
      [
        'getContext', 'listDeployments', 'upsertDeployment', 'deleteDeployment', 'assess', 'undoHorizon', 'issueDeployments',
        'previewDecision', 'postDecision', 'createSample', 'removeSample', 'resetSample', 'rotateCiToken', 'loadSandbox', 'resetSandbox',
      ].sort(),
    );
    expect(Object.keys((buildResolver() as any).defs).sort()).toEqual(Object.keys(HANDLERS).sort());
  });

  it('wraps success and failure; unknown names and prototype keys are NOT_FOUND', async () => {
    expect((await call('getContext')).ok).toBe(true);
    expect((await call('nope')).error.code).toBe('NOT_FOUND');
    expect((await call('toString')).error.code).toBe('NOT_FOUND');
    expect((await call('listDeployments', {}, { accountId: 'u-alice', extension: {} })).error.code).toBe('INVALID');
    expect((await call('listDeployments', {}, { extension: { project: { id: PROJECT_ID } } })).error.code).toBe('FORBIDDEN');
  });

  it('INTERNAL errors carry a ref and log only type/code, never payload', async () => {
    await upsert(deploy('checkout', 1, { issueKeys: ['OPS-1'] }), 0);
    world.kvs.failOn = () => true;
    const r = await call('listDeployments', { source: 'ledger', secret: 'DROP TABLE customers' });
    expect(r.error.code).toBe('INTERNAL');
    expect(r.error.ref).toMatch(/^[0-9a-f]{12}$/);
    expect(logsOf(spies)).not.toContain('DROP TABLE');
  });
});

describe('getContext', () => {
  it('admins (project admin) see CI setup data; counts per scope', async () => {
    await upsert(deploy('checkout', 1), 0);
    const r = await call('getContext');
    expect(r.data).toMatchObject({ projectKey: 'OPS', projectId: PROJECT_ID, accountId: 'u-alice', isProjectAdmin: true, ledgerCount: 1, sampleCount: 0, sample: null, ciTokenConfigured: false });
    expect(r.data.webtriggerUrl).toMatch(/^https:/);
    expect(r.data.engineVersion).toBe('2.0.0');
  });

  it('Jira admins without ADMINISTER_PROJECTS are admins; plain users get no webtrigger URL', async () => {
    world.jira.userPerms.delete('ADMINISTER_PROJECTS');
    world.jira.userPerms.add('ADMINISTER');
    expect((await call('getContext')).data.isProjectAdmin).toBe(true);
    world.jira.userPerms.delete('ADMINISTER');
    const r = await call('getContext');
    expect(r.data.isProjectAdmin).toBe(false);
    expect(r.data.webtriggerUrl).toBeUndefined();
    expect(r.data.ciTokenConfigured).toBeUndefined();
    expect((await call('rotateCiToken')).error.code).toBe('FORBIDDEN');
  });
});

describe('ledger CRUD with CAS', () => {
  it('upserts (source manual, recordedBy caller), lists, replaces by id and deletes', async () => {
    const a = await upsert(deploy('checkout', 1, { issueKeys: ['OPS-1'], source: 'ci', recordedBy: 'mallory' } as any), 0);
    expect(a.ok).toBe(true);
    expect(a.data).toMatchObject({ source: 'ledger', revision: 1, replaced: false, count: 1 });
    expect(a.data.deployment).toMatchObject({ source: 'manual', recordedBy: 'u-alice' });
    const b = await upsert(deploy('checkout', 1, { environment: 'prod-eu' }), 1);
    expect(b.data).toMatchObject({ revision: 2, replaced: true, count: 1 });
    const list = await call('listDeployments', {});
    expect(list.data.revision).toBe(2);
    expect(list.data.deployments[0].environment).toBe('prod-eu');
    const del = await call('deleteDeployment', { id: 'checkout#1', expectedRevision: 2 });
    expect(del.data).toMatchObject({ revision: 3, count: 0 });
  });

  it('keeps the three evidence states: [] declared none, entries, null not known', async () => {
    const r = await upsert(deploy('checkout', 1, { migrations: null, formats: null, config: null }), 0);
    expect(r.ok).toBe(true);
    const back = (await call('listDeployments', {})).data.deployments[0];
    expect(back.migrations).toBeNull();
    expect(back.formats).toBeNull();
    expect(back.config).toBeNull();
    const verdict = await call('assess', { service: 'checkout', undoDeploymentId: 'checkout#1' });
    expect(verdict.data.assessment.verdict).not.toBe('SAFE');
  });

  it('stale expectedRevision -> STALE_REVISION with the current revision; nothing written', async () => {
    await upsert(deploy('checkout', 1), 0);
    const r = await upsert(deploy('checkout', 2), 0);
    expect(r.error).toMatchObject({ code: 'STALE_REVISION', currentRevision: 1 });
    expect((await call('listDeployments', {})).data.deployments).toHaveLength(1);
  });

  it('engine validation -> INVALID with field issues; duplicate (service,seq) rejected at ledger level', async () => {
    const bad = await upsert({ ...deploy('checkout', 1), service: 'Bad Service!' }, 0);
    expect(bad.error.code).toBe('INVALID');
    expect(bad.error.issues.map((i: any) => i.path)).toContain('deployment.service');
    await upsert(deploy('checkout', 1), 0);
    const dup = await upsert({ ...deploy('checkout', 1), id: 'other' }, 1);
    expect(dup.error.code).toBe('INVALID');
    expect(dup.error.issues[0].path).toMatch(/^ledger\./);
  });

  it('rejects malformed payloads before storage', async () => {
    expect((await call('upsertDeployment', { deployment: [], expectedRevision: 0 })).error.code).toBe('INVALID');
    expect((await call('upsertDeployment', { deployment: deploy('a', 1), expectedRevision: -1 })).error.code).toBe('INVALID');
    expect((await call('upsertDeployment', { deployment: deploy('a', 1), expectedRevision: 0, source: 'prod' })).error.code).toBe('INVALID');
    expect((await call('deleteDeployment', { id: 'x y', expectedRevision: 0 })).error.code).toBe('INVALID');
    expect((await call('deleteDeployment', { id: 'nope', expectedRevision: 0 })).error.code).toBe('NOT_FOUND');
  });

  it('writes need Browse projects', async () => {
    world.jira.userPerms.delete('BROWSE_PROJECTS');
    expect((await upsert(deploy('checkout', 1), 0)).error.code).toBe('FORBIDDEN');
  });

  it('the sample scope is separate and its deploys are marked source sandbox', async () => {
    const r = await upsert(deploy('checkout', 1), 0, 'sample');
    expect(r.data.deployment.source).toBe('sandbox');
    expect((await call('listDeployments', { source: 'ledger' })).data.deployments).toHaveLength(0);
    expect((await call('listDeployments', { source: 'sample' })).data.deployments).toHaveLength(1);
    expect((await call('listDeployments', { source: 'sandbox' })).data.deployments).toHaveLength(1);
    expect((await call('loadSandbox', {})).data).toMatchObject({ source: 'sample', revision: 1 });
    expect((await call('getContext')).data).toMatchObject({ sampleCount: 1, sandboxCount: 1 });
  });
});

describe('assess and undoHorizon', () => {
  async function seed() {
    const i1 = world.jira.addIssue({ summary: 'Add index', assignee: { accountId: 'u-bob', displayName: 'Bob' } });
    const i2 = world.jira.addIssue({ summary: 'Drop legacy column (secret summary)' });
    await upsert(deploy('checkout', 1, { issueKeys: [i1.key] }), 0);
    await upsert(deploy('checkout', 2, { issueKeys: [i2.key], migrations: [{ path: 'db/0042.sql', sql: 'ALTER TABLE orders DROP COLUMN legacy_ref;' }] }), 1);
    await upsert(deploy('checkout', 3, { issueKeys: [i1.key] }), 2);
    return { i1, i2 };
  }

  it('returns the assessment plus live issue chips (summary, status, assignee, updated)', async () => {
    const { i1, i2 } = await seed();
    const r = await call('assess', { service: 'checkout', undoDeploymentId: 'checkout#2' });
    expect(r.data.assessment.verdict).toBe('UNSAFE');
    expect(r.data.issues[i2.key]).toMatchObject({ summary: 'Drop legacy column (secret summary)', status: 'To Do', assignee: null });
    expect(r.data.hiddenCount).toBe(0);
    const safe = await call('assess', { service: 'checkout', undoDeploymentId: 'checkout#3' });
    expect(safe.data.assessment.verdict).toBe('SAFE');
    expect(safe.data.issues[i1.key].assignee).toEqual({ accountId: 'u-bob', displayName: 'Bob' });
  });

  it('403/404 issues become {hidden:true} and are counted, never leaking the summary', async () => {
    const { i2 } = await seed();
    world.jira.forbiddenToUser.add(i2.key);
    const r = await call('assess', { service: 'checkout', undoDeploymentId: 'checkout#2' });
    expect(r.data.issues[i2.key]).toEqual({ hidden: true });
    expect(r.data.hiddenCount).toBe(1);
    expect(JSON.stringify(r.data)).not.toContain('secret summary');
    expect(r.data.assessment.verdict).toBe('UNSAFE');
  });

  it('a throttled Jira (429) is retried with bounded backoff', async () => {
    await seed();
    world.jira.throttle = 2;
    const r = await call('assess', { service: 'checkout', undoDeploymentId: 'checkout#2' });
    expect(r.ok).toBe(true);
  });

  it('unknown deploy -> NOT_FOUND; service mismatch and bad input -> INVALID', async () => {
    await seed();
    expect((await call('assess', { service: 'checkout', undoDeploymentId: 'checkout#9' })).error.code).toBe('NOT_FOUND');
    expect((await call('assess', { service: 'billing', undoDeploymentId: 'checkout#2' })).error.code).toBe('INVALID');
    expect((await call('assess', { service: 'Checkout', undoDeploymentId: 'checkout#2' })).error.code).toBe('INVALID');
  });

  it('undoHorizon returns one horizon per service, or the one asked for', async () => {
    await seed();
    await upsert(deploy('billing', 1), 3);
    const all = await call('undoHorizon', {});
    expect(all.data.horizons.map((h: any) => h.service)).toEqual(['billing', 'checkout']);
    const one = await call('undoHorizon', { service: 'checkout' });
    expect(one.data.horizons).toHaveLength(1);
    expect(one.data.horizons[0]).toMatchObject({ currentDeploymentId: 'checkout#3', safeBackTo: 'checkout#2', closedBy: { deploymentId: 'checkout#2', verdict: 'UNSAFE' } });
    expect((await call('undoHorizon', { service: 'nope' })).error.code).toBe('NOT_FOUND');
    const withH = await call('listDeployments', { withHorizons: true });
    expect(withH.data.horizons).toHaveLength(2);
  });
});

describe('issueDeployments (issue panel)', () => {
  it('lists deploys of both scopes that name the issue, with a verdict each', async () => {
    const i = world.jira.addIssue({ summary: 'Incident' });
    await upsert(deploy('checkout', 1, { issueKeys: [i.key] }), 0);
    await upsert(deploy('checkout', 2, { issueKeys: [i.key] }), 1);
    await upsert(deploy('api', 1), 2);
    await upsert(deploy('checkout', 7, { issueKeys: [i.key] }), 0, 'sample');
    const r = await call('issueDeployments', {}, ctx({ type: 'jira:issuePanel', issue: { key: i.key } }));
    expect(r.data.issueKey).toBe(i.key);
    expect(r.data.deployments.map((d: any) => [d.source, d.deploymentId, d.verdict])).toEqual([
      ['ledger', 'checkout#2', 'SAFE'],
      ['ledger', 'checkout#1', 'UNKNOWN'],
      ['sample', 'checkout#7', 'UNKNOWN'],
    ]);
  });
});

describe('rotateCiToken', () => {
  it('returns the plaintext once with the web trigger URL; only the hash is stored', async () => {
    const r = await call('rotateCiToken');
    expect(r.data.token).toMatch(/^uhz_/);
    expect(r.data.webtriggerUrl).toMatch(/^https:/);
    expect(JSON.stringify([...world.kvs.secrets.values()])).not.toContain(r.data.token);
    expect((await call('getContext')).data.ciTokenConfigured).toBe(true);
  });
});
