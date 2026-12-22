import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@forge/api', async () => (await import('./fakes')).apiModule());
vi.mock('@forge/kvs', async () => (await import('./fakes')).kvsModule());
vi.mock('@forge/resolver', async () => (await import('./fakes')).resolverModule());
vi.mock('../../src/engine', async () => (await import('./fakeEngine')).engineModule());
import { resetWorld, world } from './fakes';
import { ctx, deploy, issueCtx } from './setup';
import { invoke } from '../../src/resolvers';
import { __setDecisionWait } from '../../src/resolvers/decision';
import { keys } from '../../src/storage/store';

let spies: ReturnType<typeof vi.spyOn>[] = [];
beforeEach(() => {
  resetWorld();
  __setDecisionWait(async () => {});
  spies = [vi.spyOn(console, 'error').mockImplementation(() => {}), vi.spyOn(console, 'warn').mockImplementation(() => {})];
});
afterEach(() => spies.forEach((s) => s.mockRestore()));

const call = (name: string, payload: unknown, c: unknown) => invoke(name, payload, c) as Promise<any>;

async function setup() {
  const incident = world.jira.addIssue({ summary: 'Checkout errors after deploy' });
  const c = issueCtx(incident.key);
  await call('upsertDeployment', { deployment: deploy('checkout', 1), expectedRevision: 0 }, ctx());
  await call('upsertDeployment', { deployment: deploy('checkout', 2, { issueKeys: [incident.key] }), expectedRevision: 1 }, ctx());
  const a = (await call('assess', { service: 'checkout', undoDeploymentId: 'checkout#2' }, c)).data.assessment;
  const base = { issueKey: incident.key, digest: a.digest, note: 'Rolling back <b>now</b>\nper on-call', choice: { source: 'ledger', service: 'checkout', undoDeploymentId: 'checkout#2', path: 'rollback' } };
  return { incident, c, a, base };
}

describe('previewDecision / postDecision', () => {
  it('previews a fresh ADF comment with the issue `updated`, then posts it asUser once', async () => {
    const { incident, c, base } = await setup();
    const p = await call('previewDecision', base, c);
    expect(p.ok).toBe(true);
    expect(p.data.issueUpdated).toBe(incident.updated);
    expect(p.data.text).toContain('Undo Horizon rollback decision: Roll back checkout to checkout#1');
    expect(p.data.text).toContain('Rolling back <b>now</b>');
    expect(p.data.adf.type).toBe('doc');
    const post = await call('postDecision', { ...base, requestKey: 'req-abcdef12', issueUpdated: p.data.issueUpdated }, c);
    expect(post.data).toMatchObject({ issueKey: incident.key, duplicate: false });
    expect(incident.comments).toHaveLength(1);
    expect(world.jira.calls.find((x) => x.method === 'POST' && x.path.endsWith('/comment'))?.actor).toBe('user');
    // The note is a plain text node: no HTML or extra marks injected.
    const texts = JSON.stringify(incident.comments[0]!.body);
    expect(texts).toContain('Rolling back <b>now</b>');
  });

  it('is idempotent on requestKey: a duplicate click returns the same comment (even though `updated` moved)', async () => {
    const { incident, c, base } = await setup();
    const p = await call('previewDecision', base, c);
    const body = { ...base, requestKey: 'req-abcdef12', issueUpdated: p.data.issueUpdated };
    const first = await call('postDecision', body, c);
    const second = await call('postDecision', body, c);
    expect(second.data).toMatchObject({ commentId: first.data.commentId, duplicate: true });
    expect(incident.comments).toHaveLength(1);
  });

  it('rejects STALE_ISSUE when the issue changed since the preview', async () => {
    const { incident, c, base } = await setup();
    const p = await call('previewDecision', base, c);
    incident.updated = world.jira.tick();
    const r = await call('postDecision', { ...base, requestKey: 'req-abcdef12', issueUpdated: p.data.issueUpdated }, c);
    expect(r.error.code).toBe('STALE_ISSUE');
    expect(incident.comments).toHaveLength(0);
  });

  it('rejects STALE_ASSESSMENT when the ledger changed the digest', async () => {
    const { incident, c, base } = await setup();
    const p = await call('previewDecision', base, c);
    await call('upsertDeployment', { deployment: deploy('checkout', 2, { issueKeys: [incident.key], migrations: [{ path: 'x.sql', sql: 'DROP TABLE t;' }] }), expectedRevision: 2 }, ctx());
    const r = await call('postDecision', { ...base, requestKey: 'req-abcdef12', issueUpdated: p.data.issueUpdated }, c);
    expect(r.error.code).toBe('STALE_ASSESSMENT');
    expect(incident.comments).toHaveLength(0);
  });

  it('a concurrent in-flight claim yields DECISION_IN_PROGRESS, not a second comment', async () => {
    const { incident, c, base } = await setup();
    const p = await call('previewDecision', base, c);
    world.kvs.plain.set(keys.decision(incident.key, 'req-abcdef12'), { state: 'posting', digest: base.digest, at: new Date().toISOString(), by: 'u-bob' });
    const r = await call('postDecision', { ...base, requestKey: 'req-abcdef12', issueUpdated: p.data.issueUpdated }, c);
    expect(r.error.code).toBe('DECISION_IN_PROGRESS');
    expect(incident.comments).toHaveLength(0);
  });

  it('releases the claim when Jira refuses the comment (403 -> FORBIDDEN), so a retry can post', async () => {
    const { incident, c, base } = await setup();
    const p = await call('previewDecision', base, c);
    world.jira.userPerms.delete('ADD_COMMENTS');
    const body = { ...base, requestKey: 'req-abcdef12', issueUpdated: p.data.issueUpdated };
    expect((await call('postDecision', body, c)).error.code).toBe('FORBIDDEN');
    world.jira.userPerms.add('ADD_COMMENTS');
    expect((await call('postDecision', body, c)).ok).toBe(true);
    expect(incident.comments).toHaveLength(1);
  });

  it('validates input: other issue than the panel, unavailable path, bad digest, missing requestKey, long note', async () => {
    const { c, base } = await setup();
    const other = world.jira.addIssue({ summary: 'Other' });
    expect((await call('previewDecision', { ...base, issueKey: other.key }, c)).error.code).toBe('INVALID');
    expect((await call('previewDecision', { ...base, choice: { ...base.choice, path: 'flag-off' } }, c)).error.code).toBe('INVALID');
    expect((await call('previewDecision', { ...base, digest: 'abc' }, c)).error.code).toBe('INVALID');
    expect((await call('previewDecision', { ...base, note: 'x'.repeat(1001) }, c)).error.code).toBe('INVALID');
    expect((await call('postDecision', { ...base, issueUpdated: 'x' }, c)).error.code).toBe('INVALID');
  });

  it('an issue the caller cannot see, or in another project, is NOT_FOUND', async () => {
    const { incident, base } = await setup();
    world.jira.hiddenFromUser.add(incident.key);
    expect((await call('previewDecision', base, ctx())).error.code).toBe('NOT_FOUND');
  });
});
