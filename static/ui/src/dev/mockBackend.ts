// engine loaded by src/engine.ts. It speaks the same {ok,data}|{ok:false,error} envelope, so the UI runs
// through the real api.ts client. Jira is simulated: issues, comments, permissions (403), edits.
import type { Assessment, Deployment } from '@engine/types';
import type { AppContext, IssueInfo, SampleInfo } from '../api';
import type { EngineApi } from '../engine';
import { deployLabel, pathTitle, SAMPLE_ISSUE_TITLES, SAMPLE_VERSION_NAME, LIMITS_SENTENCE } from '../model';

export type WorldKind = 'fresh' | 'sample';

export interface Faults {
  /** The next call fails with a network error. */
  failNext: boolean;
  /** The next ledger write finds that someone else saved first (STALE_REVISION). */
  staleNext: boolean;
  /** An issue the current user may not browse (403): counted, never named. */
  hiddenIssueKey: string | null;
  /** The next N deploy-list reads return the list as it was before the last write (eventually consistent read). */
  lagReads: number;
  lagAssess: number;
  /** Writes answer with the new head {revision, deployments, horizons} instead of just {revision}. */
  writeReturnsHead: boolean;
}

interface MockIssue {
  key: string;
  summary: string;
  status: string;
  assignee: { accountId: string; displayName: string } | null;
  updated: string;
  comments: { id: string; body: string; author: string }[];
}

interface Store {
  revision: number;
  deployments: Deployment[];
  /** Snapshot before the last write, for simulating lagging reads. */
  prev?: { revision: number; deployments: Deployment[] };
}

const ME = { accountId: 'acc-me', displayName: 'Dev Harness User' };
const PEOPLE = [
  { accountId: 'acc-ana', displayName: 'Ana Ortiz' },
  { accountId: 'acc-raj', displayName: 'Raj Patel' },
  { accountId: 'acc-mei', displayName: 'Mei Chen' },
  { accountId: 'acc-tom', displayName: 'Tom Okafor' },
];
/** SAMPLE-n placeholder → index of the created issue (tax, legacy, billing, css). */
const SAMPLE_ROLE: Record<string, number> = { 'SAMPLE-1': 0, 'SAMPLE-2': 1, 'SAMPLE-7': 2, 'SAMPLE-3': 3 };

type Err = { ok: false; error: { code: string; message: string; currentRevision?: number; issues?: { path: string; message: string }[] } };
const ok = <T,>(data: T) => ({ ok: true as const, data });
const err = (code: string, message: string, extra: Partial<Err['error']> = {}): Err => ({ ok: false, error: { code, message, ...extra } });

export interface MockBackend {
  invoke(name: string, payload?: Record<string, unknown>): Promise<unknown>;
  faults: Faults;
  setAdmin(admin: boolean): void;
  /** Someone edits the issue in Jira (bumps `updated`), to exercise STALE_ISSUE. */
  touchIssue(key: string): void;
  /** Another user saves a deploy edit (bumps the revision), to exercise the stale banner. */
  otherUserEdit(source: 'ledger' | 'sample'): void;
  issueKeys(): string[];
  comments(key: string): string[];
  calls: { name: string; payload?: Record<string, unknown> }[];
}

export function createMockBackend(engine: EngineApi, kind: WorldKind, opts: { latencyMs?: number; now?: () => Date } = {}): MockBackend {
  const now = opts.now ?? (() => new Date());
  let admin = true;
  let clock = 0;
  const stamp = () => new Date(now().getTime() + clock++ * 1000).toISOString().replace('Z', '+00:00');
  const issues = new Map<string, MockIssue>();
  const addIssue = (key: string, summary: string, status: string, assignee: MockIssue['assignee']) => issues.set(key, { key, summary, status, assignee, updated: stamp(), comments: [] });
  addIssue('PAY-101', 'Checkout errors after 14:05 deploy (incident)', 'In Progress', PEOPLE[0]!);
  addIssue('PAY-102', 'Refund emails delayed', 'To Do', null);
  const ledger: Store = { revision: 0, deployments: [] };
  const sandbox: Store = { revision: 0, deployments: [] };
  let sample: SampleInfo | null = null;
  let ciToken: string | null = null;
  const decisions = new Map<string, { commentId: string; issueKey: string; digest: string }>();
  const faults: Faults = { failNext: false, staleNext: false, hiddenIssueKey: null, lagReads: 0, lagAssess: 0, writeReturnsHead: false };
  const calls: MockBackend['calls'] = [];
  let nextIssue = 201;

  function createSample(): SampleInfo {
    const keys = SAMPLE_ISSUE_TITLES.map((t, i) => {
      const key = `PAY-${nextIssue++}`;
      addIssue(key, t, i === 3 ? 'Done' : 'In Progress', PEOPLE[i % PEOPLE.length]!);
      return key;
    });
    const bind = (k: string) => (k in SAMPLE_ROLE ? keys[SAMPLE_ROLE[k]!]! : k);
    sandbox.deployments = engine.sampleLedger().map((d) => ({
      ...d,
      issueKeys: d.issueKeys.map(bind),
      flags: d.flags.map((f) => ({ ...f, guards: f.guards.map(bind) })),
      ...(d.irreversibleOps ? { irreversibleOps: d.irreversibleOps.map((o) => ({ ...o, ...(o.issueKey ? { issueKey: bind(o.issueKey) } : {}) })) } : {}),
    }));
    sandbox.revision++;
    sample = { versionId: '10500', versionName: SAMPLE_VERSION_NAME, issueKeys: keys };
    return sample;
  }
  if (kind === 'sample') createSample();

  const store = (s: unknown) => (s === 'sandbox' || s === 'sample' ? sandbox : ledger);

  function issueInfo(key: string): IssueInfo {
    if (faults.hiddenIssueKey === key) return { hidden: true };
    const i = issues.get(key);
    if (!i) return /^SAMPLE-\d+$/.test(key) ? { sample: true } : { hidden: true };
    return { summary: i.summary, status: i.status, assignee: i.assignee, updated: i.updated };
  }

  function assessIn(s: Store, service: string, id: string): Assessment | Err {
    const d = s.deployments.find((x) => x.id === id);
    if (!d) return err('NOT_FOUND', `Deploy ${id} is not in this ledger. Reload the ledger.`);
    if (d.service !== service) return err('INVALID', `Deploy ${id} belongs to ${d.service}.`);
    return engine.assess(s.deployments, { service, undoDeploymentId: id });
  }

  function commentText(issueKey: string, a: Assessment, choice: { path: string }, note: string): string {
    const p = a.paths.find((x) => x.kind === choice.path) ?? a.paths[a.paths.length - 1]!;
    const lines = [
      `Rollback decision: ${pathTitle(p, a)}`,
      `Asked: undo ${deployLabel(a.request.undoDeploymentId)} (back to ${a.targetDeploymentId ? deployLabel(a.targetDeploymentId) : 'nothing earlier'}). Undo Horizon verdict: ${a.verdict}.`,
      ...a.reasons.filter((r) => r.severity !== 'info').slice(0, 5).map((r) => `• ${r.title}${r.issueKey ? ` (${r.issueKey})` : ''}`),
      ...(note ? [`Note: ${note}`] : []),
      `Limits: ${LIMITS_SENTENCE}`,
      `Digest ${a.digest.slice(0, 12)} · engine ${a.engineVersion} · recorded in ${issueKey}`,
    ];
    return lines.join('\n');
  }

  async function handle(name: string, p: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case 'getContext': {
        const ctx: AppContext = {
          projectKey: 'PAY',
          projectId: '10001',
          accountId: ME.accountId,
          isProjectAdmin: admin,
          ledgerCount: ledger.deployments.length,
          sandboxCount: sandbox.deployments.length,
          sampleCount: sandbox.deployments.length,
          engineVersion: '2.0.0',
          sample,
          ...(admin ? { webtriggerUrl: 'https://example.invalid/x1/dev-harness-webtrigger', ciTokenConfigured: !!ciToken } : {}),
        };
        return ok(ctx);
      }
      case 'listDeployments': {
        const s0 = store(p.source);
        const lag = faults.lagReads > 0 && s0.prev;
        if (lag) faults.lagReads--;
        const s = lag ? s0.prev! : s0;
        const out: Record<string, unknown> = { revision: s.revision, deployments: structuredClone(s.deployments) };
        if (p.withHorizons === true) out.horizons = [...new Set(s.deployments.map((d) => d.service))].sort().map((svc) => engine.undoHorizon(s.deployments, svc));
        return ok(out);
      }
      case 'loadSandbox':
        if (!sandbox.deployments.length) createSample();
        return ok({ revision: sandbox.revision, deployments: structuredClone(sandbox.deployments) });
      case 'resetSample':
      case 'resetSandbox': {
        const keys = sample?.issueKeys ?? [];
        const bind = (k: string) => (k in SAMPLE_ROLE && keys.length ? keys[SAMPLE_ROLE[k]!]! : k);
        sandbox.deployments = engine.sampleLedger().map((d) => ({ ...d, issueKeys: d.issueKeys.map(bind), flags: d.flags.map((f) => ({ ...f, guards: f.guards.map(bind) })) }));
        sandbox.revision++;
        return ok({ revision: sandbox.revision });
      }
      case 'upsertDeployment':
      case 'deleteDeployment': {
        const s = store(p.source);
        if (faults.staleNext || p.expectedRevision !== s.revision) {
          faults.staleNext = false;
          s.revision++;
          return err('STALE_REVISION', 'The deploy list changed since you loaded it.', { currentRevision: s.revision });
        }
        const head = () => (faults.writeReturnsHead ? ok({ revision: s.revision, deployments: structuredClone(s.deployments) }) : ok({ revision: s.revision }));
        s.prev = { revision: s.revision, deployments: structuredClone(s.deployments) };
        if (name === 'deleteDeployment') {
          s.deployments = s.deployments.filter((d) => d.id !== p.id);
          s.revision++;
          return head();
        }
        const dep = { ...(p.deployment as Record<string, unknown>), source: s === sandbox ? 'sandbox' : 'manual', recordedBy: ME.accountId };
        const v = engine.validateDeployment(dep);
        if (!v.ok) return err('INVALID', 'The deploy has invalid fields.', { issues: v.issues.map((i) => ({ path: `deployment.${i.path}`, message: i.message })) });
        const next = [...s.deployments.filter((d) => d.id !== v.value.id), v.value];
        const all = engine.validateLedger(next);
        if (!all.ok) return err('INVALID', 'The deploy conflicts with the list.', { issues: all.issues });
        s.deployments = next;
        s.revision++;
        return head();
      }
      case 'assess': {
        const s0 = store(p.source);
        const lag = faults.lagAssess > 0 && s0.prev;
        if (lag) faults.lagAssess--;
        const s = lag ? { ...s0.prev!, prev: undefined } : s0;
        const a = assessIn(s, String(p.service), String(p.undoDeploymentId));
        if ('ok' in a) return a;
        const keys = [...new Set(a.reasons.map((r) => r.issueKey).filter((k): k is string => !!k))];
        const info = Object.fromEntries(keys.map((k) => [k, issueInfo(k)]));
        return ok({ assessment: a, issues: info, hiddenCount: Object.values(info).filter((i) => 'hidden' in i).length, revision: s.revision });
      }
      case 'previewDecision': {
        const issue = issues.get(String(p.issueKey));
        if (!issue || faults.hiddenIssueKey === issue.key) return err('NOT_FOUND', 'That issue isn’t visible to you.');
        const c = p.choice as { source: string; service: string; undoDeploymentId: string; path: string };
        const a = assessIn(store(c.source), c.service, c.undoDeploymentId);
        if ('ok' in a) return a;
        if (a.digest !== p.digest) return err('STALE_ASSESSMENT', 'The verdict changed. Review it again.');
        return ok({ issueKey: issue.key, issueUpdated: issue.updated, digest: a.digest, verdict: a.verdict, text: commentText(issue.key, a, c, String(p.note ?? '')) });
      }
      case 'postDecision': {
        const rk = String(p.requestKey);
        const prior = decisions.get(rk);
        if (prior) return ok({ issueKey: prior.issueKey, commentId: prior.commentId, digest: prior.digest, duplicate: true });
        const issue = issues.get(String(p.issueKey));
        if (!issue) return err('NOT_FOUND', 'That issue isn’t visible to you.');
        if (issue.updated !== p.issueUpdated) return err('STALE_ISSUE', 'The issue changed since the preview.');
        const c = p.choice as { source: string; service: string; undoDeploymentId: string; path: string };
        const a = assessIn(store(c.source), c.service, c.undoDeploymentId);
        if ('ok' in a) return a;
        if (a.digest !== p.digest) return err('STALE_ASSESSMENT', 'The verdict changed. Review it again.');
        const commentId = String(10000 + issue.comments.length + decisions.size);
        decisions.set(rk, { commentId, issueKey: issue.key, digest: a.digest });
        issue.comments.push({ id: commentId, body: commentText(issue.key, a, c, String(p.note ?? '')), author: ME.displayName });
        issue.updated = stamp();
        return ok({ issueKey: issue.key, commentId, digest: a.digest, duplicate: false, commentPath: `/browse/${issue.key}?focusedCommentId=${commentId}` });
      }
      case 'rotateCiToken': {
        if (!admin) return err('FORBIDDEN', 'Only a project admin can create the CI token.');
        ciToken = `uh_dev_${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 12)}`;
        return ok({ token: ciToken, createdAt: stamp() });
      }
      case 'createSample': {
        if (p.confirm !== true) return err('INVALID', 'Confirm first.');
        if (sample) return err('CONFLICT', 'The sample already exists.');
        return ok(createSample());
      }
      case 'removeSample': {
        if (p.confirm !== true) return err('INVALID', 'Confirm first.');
        for (const k of sample?.issueKeys ?? []) issues.delete(k);
        sample = null;
        sandbox.deployments = [];
        sandbox.revision++;
        return ok({});
      }
      default:
        return err('NOT_FOUND', `No resolver ${name} in the dev harness.`);
    }
  }

  return {
    faults,
    calls,
    setAdmin(a) {
      admin = a;
    },
    touchIssue(key) {
      const i = issues.get(key);
      if (i) i.updated = stamp();
    },
    otherUserEdit(source) {
      const s = source === 'sample' ? sandbox : ledger;
      s.revision++;
    },
    issueKeys: () => [...issues.keys()],
    comments: (key) => issues.get(key)?.comments.map((c) => c.body) ?? [],
    async invoke(name, payload) {
      calls.push({ name, payload });
      const ms = opts.latencyMs ?? 0;
      if (ms) await new Promise((r) => setTimeout(r, ms));
      if (faults.failNext) {
        faults.failNext = false;
        throw new Error('Simulated network failure (dev harness).');
      }
      return handle(name, payload ?? {});
    },
  };
}
