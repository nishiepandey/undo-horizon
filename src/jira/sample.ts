// created asUser, one per engine SAMPLE_ISSUES placeholder. The engine's sampleLedger() is rebound to the created keys
// with the engine's bindSampleIssueKeys() and stored in the project-scoped sample ledger (sample:<projectId>).
// "Remove sample" deletes exactly those items. Create/rollback and the label guard are adapted from
import { bindSampleIssueKeys, SAMPLE_ISSUES, sampleLedger, validateLedger } from '../engine';
import type { Deployment } from '../engine/types';
import { claimSample, commitLedger, deleteSample, getSample, putSample, SampleRecord } from '../storage/store';
import { doc, para } from './adf';
import { createIssue, createVersion, deleteIssue, deleteVersion, getIssue, listProjectVersions, pickIssueTypeId } from './api';
import type { Actor } from './client';

export const SAMPLE_VERSION_NAME = 'Undo Horizon sample';
export const SAMPLE_LABEL = 'undo-horizon-sample';

export class SampleError extends Error {
  constructor(
    public readonly code: 'ALREADY_EXISTS' | 'VERSION_NAME_TAKEN' | 'NOT_FOUND' | 'BROKEN',
    message: string,
  ) {
    super(message);
    this.name = 'SampleError';
  }
}

/** Which sample deploys a placeholder owns (for the issue description). */
function ownedDeploys(placeholder: string): string[] {
  return sampleLedger()
    .filter((d) => d.issueKeys.includes(placeholder) || (d.irreversibleOps ?? []).some((op) => op.issueKey === placeholder))
    .map((d) => d.id);
}

/** The bound, validated sample ledger for the recorded issues. */
export function boundSample(rec: SampleRecord): Deployment[] {
  const binding: Record<string, string> = {};
  for (const i of rec.issues) binding[i.placeholder] = i.key;
  if (!SAMPLE_ISSUES.every((s) => binding[s.key])) throw new SampleError('BROKEN', 'The sample is incomplete. Remove it and create it again.');
  const v = validateLedger(bindSampleIssueKeys(sampleLedger(), binding));
  if (!v.ok) throw new SampleError('BROKEN', 'The sample ledger did not validate. Report this as a bug.');
  return v.value;
}

export interface SampleResult {
  versionId: string;
  versionName: string;
  issues: { placeholder: string; key: string }[];
  issuesCreatedAs: Actor;
  revision: number;
  deployments: number;
}

/**
 * Creates the sample asUser. The sample record is claimed first (FAIL_IF_EXISTS) and updated after every Jira write,
 * so a partial failure is always removable by removeSample. On failure we roll back immediately.
 */
/**
 * Creates the sample. The caller has already been authorised as project admin OR Jira admin. The version is created
 * asUser (Jira: "Administer Jira or Administer Projects"). Issues are created asUser when the caller has Create issues,
 * partial sample deletes asApp, like removeSample.
 */
export async function createSampleWorld(projectId: string, accountId: string, nowIso: string, issueActor: Actor = 'user'): Promise<SampleResult> {
  const rec: SampleRecord = { status: 'creating', versionId: null, issues: [], createdBy: accountId, createdAt: nowIso };
  if (!(await claimSample(projectId, rec))) {
    throw new SampleError('ALREADY_EXISTS', 'The Undo Horizon sample already exists in this project. Remove it first, or reset it.');
  }
  try {
    const versions = await listProjectVersions('user', projectId);
    if (versions.some((v) => v.name === SAMPLE_VERSION_NAME)) {
      await deleteSample(projectId);
      throw new SampleError(
        'VERSION_NAME_TAKEN',
        `A version named "${SAMPLE_VERSION_NAME}" already exists and was not created by Undo Horizon. Rename or delete it first.`,
      );
    }
    const version = await createVersion(
      'user',
      projectId,
      SAMPLE_VERSION_NAME,
      'Sample data created by the Undo Horizon app. Remove it from the Undo Horizon project page > Sample.',
    );
    rec.versionId = version.id;
    await putSample(projectId, rec);

    const issueTypeId = await pickIssueTypeId(issueActor, projectId);
    for (const s of SAMPLE_ISSUES) {
      const owns = ownedDeploys(s.key);
      const created = await createIssue(issueActor, {
        projectId,
        issueTypeId,
        summary: s.summary,
        labels: [SAMPLE_LABEL],
        fixVersionId: version.id,
        description: doc(
          para(`Owns sample deploys ${owns.join(', ') || '(none)'} in the Undo Horizon sample ledger.`),
          para('Sample issue created by the Undo Horizon app. Remove it from the Undo Horizon project page > Sample.'),
        ),
      });
      rec.issues.push({ placeholder: s.key, key: created.key, id: created.id });
      await putSample(projectId, rec);
    }
    const ledger = boundSample(rec);
    const snap = await commitLedger({ source: 'sample', projectId }, 'current', { by: accountId, at: nowIso, action: 'sample-create' }, () => ledger);
    rec.status = 'ready';
    await putSample(projectId, rec);
    return {
      versionId: version.id,
      versionName: SAMPLE_VERSION_NAME,
      issues: rec.issues.map(({ placeholder, key }) => ({ placeholder, key })),
      issuesCreatedAs: issueActor,
      revision: snap.revision,
      deployments: snap.deployments.length,
    };
  } catch (e) {
    if (e instanceof SampleError && e.code === 'VERSION_NAME_TAKEN') throw e;
    // Best-effort rollback of exactly what was recorded; keep the record if anything is left over.
    try {
      await settle(projectId, rec, await removeRecorded(projectId, rec), accountId, nowIso);
    } catch {
      await putSample(projectId, { ...rec, status: 'partial' }).catch(() => undefined);
    }
    throw e;
  }
}

/** Restores the sample ledger to its pristine state (undoes live edits) for the recorded issues. */
export async function resetSampleLedger(projectId: string, accountId: string, nowIso: string): Promise<{ revision: number; deployments: number }> {
  const rec = await getSample(projectId);
  if (!rec || rec.status !== 'ready') throw new SampleError('NOT_FOUND', 'There is no sample to reset. Create it first.');
  const ledger = boundSample(rec);
  const snap = await commitLedger({ source: 'sample', projectId }, 'current', { by: accountId, at: nowIso, action: 'sample-reset' }, () => ledger);
  return { revision: snap.revision, deployments: snap.deployments.length };
}

/**
 * Deletes exactly the recorded issues (only while they still carry the sample label in this project) and the recorded
 * Jira admin, but a Jira admin outside the project's roles has no Delete issues permission. Every issue is re-read
 * asApp right before its delete; anything not provably ours is skipped and reported. Items no longer provably ours are left untouched and reported; items
 * whose delete failed stay recorded so removal can be retried.
 */
async function removeRecorded(
  projectId: string,
  rec: SampleRecord,
): Promise<{ removed: string[]; failed: SampleRecord['issues']; notOurs: string[]; versionLeft: boolean; versionRenamed: boolean }> {
  const removed: string[] = [];
  const failed: SampleRecord['issues'] = [];
  const notOurs: string[] = [];
  for (const item of rec.issues) {
    const issue = await getIssue('app', item.key);
    if (issue && (!issue.labels.includes(SAMPLE_LABEL) || issue.projectId !== projectId)) {
      notOurs.push(item.key);
      continue;
    }
    if (!issue) continue; // already gone
    if (await deleteIssue('app', item.key)) removed.push(item.key);
    else failed.push(item);
  }
  let versionLeft = false;
  let versionRenamed = false;
  if (rec.versionId) {
    const versions = await listProjectVersions('app', projectId);
    const v = versions.find((x) => x.id === rec.versionId);
    if (v && v.name !== SAMPLE_VERSION_NAME) versionRenamed = true;
    else if (v && !(await deleteVersion('app', rec.versionId))) versionLeft = true;
  }
  return { removed, failed, notOurs, versionLeft, versionRenamed };
}

async function settle(
  projectId: string,
  rec: SampleRecord,
  r: { failed: SampleRecord['issues']; versionLeft: boolean },
  accountId: string,
  nowIso: string,
): Promise<number> {
  const remaining = r.failed.length + (r.versionLeft ? 1 : 0);
  // The sample ledger goes with the sample (its deploys point at the removed issues).
  await commitLedger({ source: 'sample', projectId }, 'current', { by: accountId, at: nowIso, action: 'sample-remove' }, () => []);
  if (remaining === 0) await deleteSample(projectId);
  else await putSample(projectId, { ...rec, status: 'partial', issues: r.failed, versionId: r.versionLeft ? rec.versionId : null });
  return remaining;
}

export async function removeSampleWorld(
  projectId: string,
  accountId: string,
  nowIso: string,
): Promise<{
  removedIssues: number;
  removed: string[];
  failed: string[];
  leftUntouched: string[];
  versionRemoved: boolean;
  versionLeftUntouched: boolean;
}> {
  const rec = await getSample(projectId);
  if (!rec) throw new SampleError('NOT_FOUND', 'There is no Undo Horizon sample to remove in this project.');
  const r = await removeRecorded(projectId, rec);
  await settle(projectId, rec, r, accountId, nowIso);
  return {
    removedIssues: r.removed.length,
    /** Issue keys deleted now. */
    removed: r.removed,
    /** Deletes Jira refused; still recorded, so Remove can be retried. */
    failed: r.failed.map((i) => i.key),
    /** Recorded issues that lost the undo-horizon-sample label or moved project: never deleted. */
    leftUntouched: r.notOurs,
    versionRemoved: !r.versionLeft && !r.versionRenamed,
    /** The sample version was renamed by someone: not deleted. */
    versionLeftUntouched: r.versionRenamed,
  };
}
