import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@forge/api', async () => (await import('./fakes')).apiModule());
vi.mock('@forge/kvs', async () => (await import('./fakes')).kvsModule());
vi.mock('@forge/resolver', async () => (await import('./fakes')).resolverModule());
vi.mock('../../src/engine', async () => (await import('./fakeEngine')).engineModule());
import { resetWorld, world } from './fakes';
import { sampleLedger } from './fakeEngine';
import { ctx, PROJECT_ID } from './setup';
import { invoke } from '../../src/resolvers';
import { SAMPLE_LABEL, SAMPLE_VERSION_NAME } from '../../src/jira/sample';
import { getSample } from '../../src/storage/store';

let spies: ReturnType<typeof vi.spyOn>[] = [];
beforeEach(() => {
  resetWorld();
  spies = [vi.spyOn(console, 'error').mockImplementation(() => {}), vi.spyOn(console, 'warn').mockImplementation(() => {})];
});
afterEach(() => spies.forEach((s) => s.mockRestore()));

const call = (name: string, payload: unknown = {}) => invoke(name, payload, ctx()) as Promise<any>;

describe('sample world in Jira', () => {
  it('requires explicit {confirm:true}', async () => {
    expect((await call('createSample', {})).error.code).toBe('INVALID');
    expect((await call('createSample', { confirm: 'yes' })).error.code).toBe('INVALID');
    expect(world.jira.calls).toHaveLength(0);
  });

  it('creates 1 version + 4 labelled issues asUser and a bound sample ledger', async () => {
    const r = await call('createSample', { confirm: true });
    expect(r.ok).toBe(true);
    expect(r.data.versionName).toBe(SAMPLE_VERSION_NAME);
    expect(r.data.issues.map((i: any) => i.placeholder)).toEqual(['SAMPLE-1', 'SAMPLE-2', 'SAMPLE-3', 'SAMPLE-7']);
    expect([...world.jira.issues.values()].map((i) => i.summary)).toContain('Billing: invoice v2 totals');
    const created = [...world.jira.issues.values()];
    expect(created).toHaveLength(4);
    for (const i of created) {
      expect(i.labels).toEqual([SAMPLE_LABEL]);
      expect(i.fixVersions).toEqual([r.data.versionId]);
    }
    expect(world.jira.calls.filter((c) => c.method === 'POST').every((c) => c.actor === 'user')).toBe(true);

    const ledger = (await call('listDeployments', { source: 'sample' })).data;
    expect(ledger.deployments).toHaveLength(sampleLedger().length);
    const keys = new Set(created.map((i) => i.key));
    for (const d of ledger.deployments) {
      expect(d.source).toBe('sandbox');
      for (const k of d.issueKeys) expect(keys.has(k)).toBe(true);
      for (const f of d.flags) for (const k of f.guards) expect(keys.has(k)).toBe(true);
      for (const op of d.irreversibleOps ?? []) expect(keys.has(op.issueKey)).toBe(true);
    }
    expect((await call('listDeployments', { source: 'ledger' })).data.deployments).toHaveLength(0);
    expect((await call('getContext')).data.sample).toMatchObject({ status: 'ready', versionName: SAMPLE_VERSION_NAME, issueKeys: r.data.issueKeys });
    expect(r.data.issueKeys).toHaveLength(4);
  });

  it('refuses a second sample and a foreign version with the same name', async () => {
    await call('createSample', { confirm: true });
    expect((await call('createSample', { confirm: true })).error.code).toBe('CONFLICT');
    resetWorld();
    world.jira.versions.push({ id: '5', name: SAMPLE_VERSION_NAME, projectId: PROJECT_ID });
    const r = await call('createSample', { confirm: true });
    expect(r.error.code).toBe('CONFLICT');
    expect(await getSample(PROJECT_ID)).toBeUndefined();
    expect(world.jira.issues.size).toBe(0);
  });

  it('rolls back what it created when a Jira write fails midway', async () => {
    world.jira.failCreateAt = 3;
    const r = await call('createSample', { confirm: true });
    expect(r.ok).toBe(false);
    expect(world.jira.issues.size).toBe(0);
    expect(world.jira.versions).toHaveLength(0);
    expect(await getSample(PROJECT_ID)).toBeUndefined();
  });

  it('authorises the caller as project admin OR Jira admin only (plain members are refused)', async () => {
    world.jira.userPerms.delete('ADMINISTER_PROJECTS');
    const r = await call('createSample', { confirm: true });
    expect(r.error.code).toBe('FORBIDDEN');
    expect(r.error.message).toContain('administrator');
    expect((await call('removeSample', { confirm: true })).error.code).toBe('FORBIDDEN');
    expect(world.jira.issues.size).toBe(0);
  });

  it('a Jira admin outside the project roles (no Create/Delete issues) can create and remove the sample via the app', async () => {
    world.jira.userPerms = new Set(['BROWSE_PROJECTS', 'ADMINISTER']);
    const r = await call('createSample', { confirm: true });
    expect(r.ok).toBe(true);
    expect(r.data.issuesCreatedAs).toBe('app');
    const creates = world.jira.calls.filter((c) => c.method === 'POST' && c.path === '/rest/api/3/issue');
    expect(creates).toHaveLength(4);
    expect(creates.every((c) => c.actor === 'app')).toBe(true);
    for (const i of world.jira.issues.values()) expect(i.labels).toEqual([SAMPLE_LABEL]);
    expect(world.jira.calls.find((c) => c.path === '/rest/api/3/version')?.actor).toBe('user');

    world.jira.calls.length = 0;
    const del = await call('removeSample', { confirm: true });
    expect(del.data).toMatchObject({ removedIssues: 4, failed: [], leftUntouched: [], versionRemoved: true });
    expect(world.jira.issues.size).toBe(0);
    expect(world.jira.versions).toHaveLength(0);
    expect(world.jira.calls.filter((c) => c.method === 'DELETE').every((c) => c.actor === 'app')).toBe(true);
  });

  it('creates issues asUser when the admin has Create issues', async () => {
    const r = await call('createSample', { confirm: true });
    expect(r.data.issuesCreatedAs).toBe('user');
    expect(world.jira.calls.filter((c) => c.method === 'POST' && c.path === '/rest/api/3/issue').every((c) => c.actor === 'user')).toBe(true);
  });

  it('removeSample never deletes an issue lacking the undo-horizon-sample label (or moved to another project)', async () => {
    world.jira.projects.push({ id: '20000', key: 'OTHER', name: 'Other', projectTypeKey: 'software' });
    await call('createSample', { confirm: true });
    const rec = (await getSample(PROJECT_ID))!;
    const [a, b, c, d] = rec.issues.map((i) => world.jira.issues.get(i.key)!);
    a!.labels = [];
    b!.labels = ['something-else'];
    c!.projectId = '20000';
    const r = await call('removeSample', { confirm: true });
    expect(r.data.leftUntouched.sort()).toEqual([a!.key, b!.key, c!.key].sort());
    expect(r.data.removed).toEqual([d!.key]);
    const deleted = world.jira.calls.filter((x) => x.method === 'DELETE' && x.path.startsWith('/rest/api/3/issue/')).map((x) => decodeURIComponent(x.path.split('/').pop()!));
    expect(deleted).toEqual([d!.key]);
    for (const i of [a, b, c]) expect(world.jira.issues.has(i!.key)).toBe(true);
  });

  it('leaves a renamed sample version alone and reports it', async () => {
    await call('createSample', { confirm: true });
    const rec = (await getSample(PROJECT_ID))!;
    world.jira.versions.find((v) => v.id === rec.versionId)!.name = 'Release 7';
    const r = await call('removeSample', { confirm: true });
    expect(r.data).toMatchObject({ versionRemoved: false, versionLeftUntouched: true });
    expect(world.jira.versions).toHaveLength(1);
  });

  it('remove deletes exactly the recorded labelled issues, the version and the sample ledger', async () => {
    await call('createSample', { confirm: true });
    const unrelated = world.jira.addIssue({ summary: 'Real work', labels: [SAMPLE_LABEL] });
    const rec = (await getSample(PROJECT_ID))!;
    // One sample issue lost its label: it is no longer provably ours and must be left alone.
    world.jira.issues.get(rec.issues[3]!.key)!.labels = [];
    expect((await call('removeSample', {})).error.code).toBe('INVALID');
    const r = await call('removeSample', { confirm: true });
    expect(r.data).toMatchObject({ removedIssues: 3, failed: [], leftUntouched: [rec.issues[3]!.key], versionRemoved: true });
    expect(r.data.removed).toEqual(rec.issues.slice(0, 3).map((i) => i.key));
    expect(world.jira.issues.has(unrelated.key)).toBe(true);
    expect(world.jira.issues.has(rec.issues[3]!.key)).toBe(true);
    expect(world.jira.versions).toHaveLength(0);
    expect((await call('listDeployments', { source: 'sample' })).data.deployments).toHaveLength(0);
    expect(await getSample(PROJECT_ID)).toBeUndefined();
    expect((await call('removeSample', { confirm: true })).error.code).toBe('NOT_FOUND');
  });

  it('reset restores the pristine sample ledger after a live edit', async () => {
    await call('createSample', { confirm: true });
    const before = (await call('listDeployments', { source: 'sample' })).data;
    const d = before.deployments.find((x: any) => x.id === 'checkout#1432');
    await call('upsertDeployment', { source: 'sample', expectedRevision: before.revision, deployment: { ...d, migrations: [] } });
    expect((await call('resetSample', {})).error.code).toBe('INVALID');
    const r = await call('resetSample', { confirm: true });
    expect(r.ok).toBe(true);
    const after = (await call('listDeployments', { source: 'sample' })).data;
    expect(after.deployments.find((x: any) => x.id === 'checkout#1432').migrations).toEqual(d.migrations);
    // Legacy alias used by the UI banner: no confirm payload needed, same effect.
    expect((await call('resetSandbox')).ok).toBe(true);
  });
});

describe('sample binding', () => {
  it('binds every placeholder (issueKeys, flag guards, op owners) to the created issue for that placeholder', async () => {
    const r = await call('createSample', { confirm: true });
    const key = Object.fromEntries(r.data.issues.map((i: any) => [i.placeholder, i.key]));
    const byId = Object.fromEntries((await call('listDeployments', { source: 'sample' })).data.deployments.map((d: any) => [d.id, d]));
    expect(byId['checkout#1432'].issueKeys).toEqual([key['SAMPLE-2']]);
    expect(byId['checkout#1432'].flags[0].guards).toEqual([key['SAMPLE-2']]);
    expect(byId['checkout#1433'].issueKeys).toEqual([key['SAMPLE-3']]);
    expect(byId['billing#87'].irreversibleOps[0].issueKey).toBe(key['SAMPLE-7']);
  });
});
