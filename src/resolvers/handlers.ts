// AppError / JiraError / StaleRevisionError; index.ts wraps them in the {ok,data}|{ok:false,error} envelope.
//
// Permission model:
// - Reads (listDeployments, assess, undoHorizon, issueDeployments) trust the Forge-signed module context: the module only
//   renders for users who can see the project. Linked issues are fetched asUser, so Jira hides what the caller can't see.
// - Ledger and sample-ledger writes need BROWSE_PROJECTS (asUser /mypermissions).
import { webTrigger } from '@forge/api';
import { ENGINE_VERSION } from '../engine/types';
import type { Deployment } from '../engine/types';
import { adminOk, myPermissions } from '../jira/api';
import { createSampleWorld, removeSampleWorld, resetSampleLedger, SAMPLE_VERSION_NAME, SampleError } from '../jira/sample';
import {
  commitLedger,
  getCiLast,
  getCiToken,
  getSample,
  ledgerSummary,
  LedgerSource,
  readLedger,
  Scope,
} from '../storage/store';
import { rotateToken } from '../storage/token';
import { Ctx, DEPLOYMENT_ID_RE, obj, parseRevision, parseSource, requireProject, requireUser, SERVICE_RE, str } from './context';
import { AppError, bad } from './envelope';
import { applyDelete, applyUpsert, assessIn, horizonsIn, issueChips, issueKeysOf } from './ops';
import { ISSUE_KEY_RE } from '../jira/api';

export const WEBTRIGGER_KEY = 'ingest-deployment';
const now = () => new Date().toISOString();

async function isProjectAdmin(projectId: string): Promise<boolean> {
  return adminOk(await myPermissions({ projectId }, ['ADMINISTER_PROJECTS', 'ADMINISTER']));
}

async function requireAdmin(projectId: string): Promise<void> {
  if (!(await isProjectAdmin(projectId))) {
    throw new AppError('FORBIDDEN', 'Only project administrators or Jira administrators can do this.');
  }
}

async function requireBrowse(projectId: string): Promise<void> {
  const p = await myPermissions({ projectId }, ['BROWSE_PROJECTS']);
  if (!p.BROWSE_PROJECTS) throw new AppError('FORBIDDEN', 'You need the Browse projects permission in this project to change its deploy ledger.');
}

function scopeOf(ctx: Ctx, source: LedgerSource): Scope {
  return { source, projectId: requireProject(ctx) };
}

async function webtriggerUrl(): Promise<string | null> {
  try {
    return await webTrigger.getUrl(WEBTRIGGER_KEY);
  } catch {
    return null;
  }
}

function sampleError(e: unknown): never {
  if (e instanceof SampleError) {
    throw new AppError(e.code === 'NOT_FOUND' ? 'NOT_FOUND' : e.code === 'BROKEN' ? 'INTERNAL' : 'CONFLICT', e.message);
  }
  throw e;
}

// ---------------- context ----------------

export async function getContextR(_p: unknown, ctx: Ctx) {
  const accountId = requireUser(ctx);
  const projectId = requireProject(ctx);
  const [admin, ledger, sample, sampleRec] = await Promise.all([
    isProjectAdmin(projectId),
    ledgerSummary({ source: 'ledger', projectId }),
    ledgerSummary({ source: 'sample', projectId }),
    getSample(projectId),
  ]);
  const data: Record<string, unknown> = {
    projectKey: ctx.projectKey ?? null,
    projectId,
    accountId,
    issueKey: ctx.issueKey ?? null,
    extensionType: ctx.extensionType ?? null,
    isProjectAdmin: admin,
    ledgerCount: ledger.count,
    ledgerRevision: ledger.revision,
    ledgerServices: ledger.services,
    sampleCount: sample.count,
    sandboxCount: sample.count,
    sampleRevision: sample.revision,
    sample: sampleRec
      ? {
          status: sampleRec.status,
          versionId: sampleRec.versionId,
          versionName: SAMPLE_VERSION_NAME,
          issueKeys: sampleRec.issues.map((i) => i.key),
          issues: sampleRec.issues.map(({ placeholder, key }) => ({ placeholder, key })),
        }
      : null,
    engineVersion: ENGINE_VERSION,
  };
  if (admin) {
    const [token, last, url] = await Promise.all([getCiToken(projectId), getCiLast(projectId), webtriggerUrl()]);
    data.ciTokenConfigured = !!token;
    data.ciTokenCreatedAt = token?.createdAt ?? null;
    data.ciLastDelivery = last ?? null;
    if (url) data.webtriggerUrl = url;
  }
  return data;
}

// ---------------- ledger ----------------

function parseMinRevision(v: unknown): number {
  return v === undefined || v === null ? 0 : parseRevision(v);
}

/** The full ledger head as returned by reads AND writes, so the UI never needs a re-read after its own save. */
function headOut(source: LedgerSource, snap: { revision: number; deployments: Deployment[]; updatedAt: string | null; stale?: boolean }, withHorizons: boolean) {
  const out: Record<string, unknown> = { source, revision: snap.revision, updatedAt: snap.updatedAt, deployments: snap.deployments };
  if (snap.stale) out.stale = true;
  if (withHorizons) Object.assign(out, horizonsIn(snap.deployments));
  return out;
}

export async function listDeploymentsR(payload: unknown, ctx: Ctx) {
  const p = obj(payload);
  const source = parseSource(p.source);
  const snap = await readLedger(scopeOf(ctx, source), parseMinRevision(p.minRevision));
  return headOut(source, snap, p.withHorizons === true);
}

export async function upsertDeploymentR(payload: unknown, ctx: Ctx) {
  const accountId = requireUser(ctx);
  const p = obj(payload);
  const source = parseSource(p.source);
  const scope = scopeOf(ctx, source);
  const expected = parseRevision(p.expectedRevision);
  const raw = p.deployment;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('deployment must be an object.', 'deployment');
  await requireBrowse(scope.projectId);
  // Bookkeeping set server-side; migrations/formats/config pass through untouched ([] = none, null = not known).
  const input: Record<string, unknown> = { ...(raw as Record<string, unknown>), source: source === 'ledger' ? 'manual' : 'sandbox', recordedBy: accountId };
  let saved: Deployment | undefined;
  let replaced = false;
  const snap = await commitLedger(scope, expected, { by: accountId, at: now(), action: 'upsert', deploymentId: String(input.id ?? '').slice(0, 64) }, (cur) => {
    const r = applyUpsert(cur, input);
    saved = r.deployment;
    replaced = r.replaced;
    return r.next;
  });
  return { ...headOut(source, snap, p.withHorizons !== false), deployment: saved, replaced, count: snap.deployments.length };
}

export async function deleteDeploymentR(payload: unknown, ctx: Ctx) {
  const accountId = requireUser(ctx);
  const p = obj(payload);
  const source = parseSource(p.source);
  const scope = scopeOf(ctx, source);
  const expected = parseRevision(p.expectedRevision);
  const id = str(p.id, 'id', DEPLOYMENT_ID_RE, 'deployment id');
  await requireBrowse(scope.projectId);
  const snap = await commitLedger(scope, expected, { by: accountId, at: now(), action: 'delete', deploymentId: id }, (cur) => applyDelete(cur, id));
  return { ...headOut(source, snap, p.withHorizons !== false), deleted: id, count: snap.deployments.length };
}

// ---------------- verdicts ----------------

export async function assessR(payload: unknown, ctx: Ctx) {
  const p = obj(payload);
  const source = parseSource(p.source);
  const service = str(p.service, 'service', SERVICE_RE);
  const undoDeploymentId = str(p.undoDeploymentId, 'undoDeploymentId', DEPLOYMENT_ID_RE, 'deployment id');
  const snap = await readLedger(scopeOf(ctx, source), parseMinRevision(p.minRevision));
  const assessment = assessIn(snap.deployments, service, undoDeploymentId);
  const undo = snap.deployments.find((d) => d.id === undoDeploymentId);
  const chips = await issueChips(issueKeysOf(assessment, undo?.issueKeys ?? []));
  return { source, revision: snap.revision, ...(snap.stale ? { stale: true } : {}), assessment, issues: chips.issues, hiddenCount: chips.hiddenCount, issuesTruncated: chips.truncated };
}

export async function undoHorizonR(payload: unknown, ctx: Ctx) {
  const p = obj(payload);
  const source = parseSource(p.source);
  const service = p.service === undefined || p.service === null ? undefined : str(p.service, 'service', SERVICE_RE);
  const snap = await readLedger(scopeOf(ctx, source), parseMinRevision(p.minRevision));
  if (service && !snap.deployments.some((d) => d.service === service)) {
    throw new AppError('NOT_FOUND', `No deploys of ${service} in this ledger.`);
  }
  return { source, revision: snap.revision, ...(snap.stale ? { stale: true } : {}), ...horizonsIn(snap.deployments, service) };
}

/** Issue panel: deploys (ledger and sample) that list the issue, each with the verdict for undoing it. */
export async function issueDeploymentsR(payload: unknown, ctx: Ctx) {
  const projectId = requireProject(ctx);
  const issueKey = str(obj(payload).issueKey ?? ctx.issueKey, 'issueKey', ISSUE_KEY_RE, 'issueKey');
  const out: { source: LedgerSource; revision: number; deploymentId: string; service: string; seq: number; environment: string; deployedAt: string; verdict: string | null; digest: string | null }[] = [];
  const revisions: Record<string, number> = {};
  for (const source of ['ledger', 'sample'] as const) {
    const snap = await readLedger({ source, projectId });
    revisions[source] = snap.revision;
    const matches = snap.deployments
      .filter((d) => d.issueKeys.includes(issueKey) || (d.irreversibleOps ?? []).some((op) => op.issueKey === issueKey))
      .sort((a, b) => (a.service === b.service ? b.seq - a.seq : a.service.localeCompare(b.service)))
      .slice(0, 20);
    for (const d of matches) {
      let verdict: string | null = null;
      let digest: string | null = null;
      try {
        const a = assessIn(snap.deployments, d.service, d.id);
        verdict = a.verdict;
        digest = a.digest;
      } catch {
        // shown as "could not assess" in the panel
      }
      out.push({ source, revision: snap.revision, deploymentId: d.id, service: d.service, seq: d.seq, environment: d.environment, deployedAt: d.deployedAt, verdict, digest });
    }
  }
  return { issueKey, revisions, deployments: out };
}


export async function createSampleR(payload: unknown, ctx: Ctx) {
  const projectId = requireProject(ctx);
  const accountId = requireUser(ctx);
  if (obj(payload).confirm !== true) {
    throw bad('Confirm to create the sample: 1 fix version and 4 issues labelled undo-horizon-sample in this project.', 'confirm');
  }
  // Create issues, else asApp (still labelled undo-horizon-sample and recorded).
  const perms = await myPermissions({ projectId }, ['ADMINISTER_PROJECTS', 'ADMINISTER', 'CREATE_ISSUES']);
  if (!adminOk(perms)) throw new AppError('FORBIDDEN', 'Creating the sample needs project administrator or Jira administrator permission.');
  try {
    const r = await createSampleWorld(projectId, accountId, now(), perms.CREATE_ISSUES ? 'user' : 'app');
    return { ...r, issueKeys: r.issues.map((i) => i.key) };
  } catch (e) {
    return sampleError(e);
  }
}

export async function removeSampleR(payload: unknown, ctx: Ctx) {
  const projectId = requireProject(ctx);
  const accountId = requireUser(ctx);
  if (obj(payload).confirm !== true) throw bad('Confirm to delete the 4 sample issues, the sample version and the sample ledger.', 'confirm');
  // Jira admin, and the app deletes (asApp) exactly the recorded issues that still carry the sample label.
  const perms = await myPermissions({ projectId }, ['ADMINISTER_PROJECTS', 'ADMINISTER']);
  if (!adminOk(perms)) throw new AppError('FORBIDDEN', 'Removing the sample needs project administrator or Jira administrator permission.');
  try {
    return await removeSampleWorld(projectId, accountId, now());
  } catch (e) {
    return sampleError(e);
  }
}

/**
 * sandbox IS the project's sample ledger: loadSandbox = listDeployments({source:'sample'}); resetSandbox = resetSample
 * (the button click is the confirmation; it only rewrites app storage, never Jira).
 */
export async function loadSandboxR(payload: unknown, ctx: Ctx) {
  return listDeploymentsR({ ...obj(payload), source: 'sample' }, ctx);
}

export async function resetSandboxR(_payload: unknown, ctx: Ctx) {
  return resetSampleR({ confirm: true }, ctx);
}

/** Restores the sample ledger after live edits (e.g. the film's 0042 change). Issues are untouched. */
export async function resetSampleR(payload: unknown, ctx: Ctx) {
  const projectId = requireProject(ctx);
  const accountId = requireUser(ctx);
  if (obj(payload).confirm !== true) throw bad('Confirm to restore the sample ledger to its original deploys.', 'confirm');
  await requireBrowse(projectId);
  try {
    return await resetSampleLedger(projectId, accountId, now());
  } catch (e) {
    return sampleError(e);
  }
}

// ---------------- CI ----------------

export async function rotateCiTokenR(_p: unknown, ctx: Ctx) {
  const projectId = requireProject(ctx);
  const accountId = requireUser(ctx);
  await requireAdmin(projectId);
  const createdAt = now();
  const token = await rotateToken(projectId, accountId, createdAt);
  return { token, createdAt, shownOnce: true, webtriggerUrl: await webtriggerUrl(), projectKey: ctx.projectKey ?? null };
}
