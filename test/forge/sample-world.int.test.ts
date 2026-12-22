// make the film's live edit (0042 DROP -> nullable ADD), reset, and ask the MCP tool about the sample.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@forge/api', async () => (await import('./fakes')).apiModule());
vi.mock('@forge/kvs', async () => (await import('./fakes')).kvsModule());
vi.mock('@forge/resolver', async () => (await import('./fakes')).resolverModule());
import * as engine from '../../src/engine';
import { resetWorld, world } from './fakes';
import { ctx } from './setup';
import { invoke } from '../../src/resolvers';
import { assessRollback, undoHorizonTool } from '../../src/mcp/actions';

const e = engine as any;
const ready = ['assess', 'undoHorizon', 'sampleLedger', 'bindSampleIssueKeys', 'validateLedger', 'validateDeployment'].every((n) => typeof e[n] === 'function');
const call = (name: string, payload: unknown = {}) => invoke(name, payload, ctx()) as Promise<any>;

let spies: ReturnType<typeof vi.spyOn>[] = [];
beforeEach(() => {
  resetWorld();
  spies = [vi.spyOn(console, 'error').mockImplementation(() => {}), vi.spyOn(console, 'warn').mockImplementation(() => {})];
});
afterEach(() => spies.forEach((s) => s.mockRestore()));

describe.skipIf(!ready)('sample world (real engine)', () => {
  it('create -> horizon -> assess with live chips -> live edit -> reset -> MCP', async () => {
    const created = await call('createSample', { confirm: true });
    expect(created.ok).toBe(true);
    const legacyKey = created.data.issues.find((i: any) => i.placeholder === 'SAMPLE-2').key;

    const h = await call('undoHorizon', { source: 'sample' });
    const checkout = h.data.horizons.find((x: any) => x.service === 'checkout');
    expect(checkout.safeBackTo).toBe('checkout#1432');
    expect(checkout.closedBy.deploymentId).toBe('checkout#1432');

    const a = await call('assess', { source: 'sample', service: 'checkout', undoDeploymentId: 'checkout#1432' });
    expect(a.data.assessment.verdict).toBe('UNSAFE');
    expect(a.data.assessment.reasons.map((r: any) => r.rule)).toEqual(expect.arrayContaining(['R1-schema', 'R2-format', 'R3-dependent']));
    expect(a.data.issues[legacyKey]).toMatchObject({ summary: expect.stringContaining('legacy_ref'), status: 'To Do' });
    expect(a.data.hiddenCount).toBe(0);
    expect((await call('assess', { source: 'sample', service: 'checkout', undoDeploymentId: 'checkout#1433' })).data.assessment.verdict).toBe('SAFE');

    // Film's live change: replace DROP COLUMN with a nullable ADD COLUMN in 0042.
    const list = (await call('listDeployments', { source: 'sample' })).data;
    const d1432 = list.deployments.find((d: any) => d.id === 'checkout#1432');
    const edited = { ...d1432, migrations: [{ path: d1432.migrations[0].path, sql: 'ALTER TABLE orders ADD COLUMN legacy_note text NULL;\n' }] };
    const up = await call('upsertDeployment', { source: 'sample', expectedRevision: list.revision, deployment: edited });
    expect(up.ok).toBe(true);
    const b = await call('assess', { source: 'sample', service: 'checkout', undoDeploymentId: 'checkout#1432' });
    const rules = b.data.assessment.reasons.filter((r: any) => r.severity === 'block').map((r: any) => r.rule);
    expect(rules).not.toContain('R1-schema');
    expect(rules).toEqual(expect.arrayContaining(['R2-format', 'R3-dependent']));
    expect(b.data.assessment.digest).not.toBe(a.data.assessment.digest);

    expect((await call('resetSample', { confirm: true })).ok).toBe(true);
    const c = await call('assess', { source: 'sample', service: 'checkout', undoDeploymentId: 'checkout#1432' });
    expect(c.data.assessment.digest).toBe(a.data.assessment.digest);

    const mcp: any = await assessRollback({ projectKey: 'OPS', service: 'checkout', deploymentId: 'checkout#1432', source: 'sample' });
    expect(mcp).toMatchObject({ ok: true, verdict: 'UNSAFE', digest: a.data.assessment.digest });
    const hz: any = await undoHorizonTool({ projectKey: 'OPS', service: 'checkout', source: 'sample' });
    expect(hz).toMatchObject({ ok: true, safeBackTo: 'checkout#1432' });
    expect(world.jira.issues.size).toBe(4);
  });

  it('a manual deploy with "not known" migrations is never SAFE', async () => {
    const base = { service: 'api', environment: 'production', issueKeys: [], flags: [], dependsOn: [], formats: { reads: [], writes: [] }, config: [] };
    await call('upsertDeployment', { expectedRevision: 0, deployment: { ...base, id: 'api#1', seq: 1, deployedAt: '2026-12-20T09:00:00Z', migrations: [] } });
    const r = await call('upsertDeployment', { expectedRevision: 1, deployment: { ...base, id: 'api#2', seq: 2, deployedAt: '2026-12-21T09:00:00Z', migrations: null } });
    expect(r.ok).toBe(true);
    const a = await call('assess', { service: 'api', undoDeploymentId: 'api#2' });
    expect(a.data.assessment.verdict).not.toBe('SAFE');
  });
});
