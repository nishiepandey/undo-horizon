// idempotent on requestKey (a duplicate click returns the existing commentId) and rejects STALE_ISSUE when the issue's
// `updated` moved since the preview. The comment is posted asUser, so Jira enforces Add Comments.
import type { Assessment, PathKind, UndoPath } from '../engine/types';
import { adfToText, buildDecisionAdf, AdfDoc } from '../jira/adf';
import { addComment, getIssue, IssueBasics } from '../jira/api';
import { claimDecision, completeDecision, getDecision, LedgerSource, readLedger, releaseDecision } from '../storage/store';
import { Ctx, DEPLOYMENT_ID_RE, DIGEST_RE, obj, parseNote, parseSource, REQUEST_KEY_RE, requireProject, requireUser, SERVICE_RE, str } from './context';
import { AppError, bad } from './envelope';
import { assessIn } from './ops';
import { ISSUE_KEY_RE } from '../jira/api';

const PATH_KINDS: PathKind[] = ['rollback', 'partial-rollback', 'flag-off', 'fix-forward'];

interface ParsedDecision {
  issueKey: string;
  digest: string;
  note: string;
  source: LedgerSource;
  service: string;
  undoDeploymentId: string;
  path: PathKind;
  targetDeploymentId?: string;
}

/** Accepts {issueKey, digest, note, choice:{source, service, undoDeploymentId, path, targetDeploymentId?}}. */
function parseDecision(payload: unknown, ctx: Ctx): ParsedDecision {
  const p = obj(payload);
  const c = obj(p.choice);
  const issueKey = str(p.issueKey ?? ctx.issueKey, 'issueKey', ISSUE_KEY_RE, 'issueKey');
  if (ctx.issueKey && issueKey !== ctx.issueKey) throw bad('Record the decision on the issue this panel is open on.', 'issueKey');
  if (!PATH_KINDS.includes(c.path as PathKind)) throw bad(`choice.path must be one of ${PATH_KINDS.join(', ')}.`, 'choice.path');
  const out: ParsedDecision = {
    issueKey,
    digest: str(p.digest, 'digest', DIGEST_RE),
    note: parseNote(p.note),
    source: parseSource(c.source),
    service: str(c.service, 'choice.service', SERVICE_RE, 'service'),
    undoDeploymentId: str(c.undoDeploymentId, 'choice.undoDeploymentId', DEPLOYMENT_ID_RE, 'deployment id'),
    path: c.path as PathKind,
  };
  if (c.targetDeploymentId !== undefined) out.targetDeploymentId = str(c.targetDeploymentId, 'choice.targetDeploymentId', DEPLOYMENT_ID_RE, 'target deployment id');
  return out;
}

/** The issue must be visible to the caller and belong to the context project; else NOT_FOUND (no oracle). */
async function visibleIssue(projectId: string, issueKey: string): Promise<IssueBasics> {
  const issue = await getIssue('user', issueKey);
  if (!issue || issue.projectId !== projectId) throw new AppError('NOT_FOUND', `Issue ${issueKey} was not found in this project.`);
  return issue;
}

interface Fresh {
  assessment: Assessment;
  path: UndoPath;
  adf: AdfDoc;
}

async function fresh(projectId: string, d: ParsedDecision): Promise<Fresh> {
  const { deployments } = await readLedger({ source: d.source, projectId });
  const assessment = assessIn(deployments, d.service, d.undoDeploymentId);
  if (assessment.digest !== d.digest) {
    throw new AppError('STALE_ASSESSMENT', 'The verdict changed since you opened it. Review the updated card before recording a decision.');
  }
  const path = assessment.paths.find(
    (p) => p.kind === d.path && (d.targetDeploymentId === undefined || p.targetDeploymentId === d.targetDeploymentId),
  );
  if (!path) throw bad(`"${d.path}" is not an available path for this rollback.`, 'choice.path');
  return { assessment, path, adf: buildDecisionAdf({ assessment, path, note: d.note, source: d.source }) };
}

export async function previewDecisionR(payload: unknown, ctx: Ctx) {
  const projectId = requireProject(ctx);
  const d = parseDecision(payload, ctx);
  const issue = await visibleIssue(projectId, d.issueKey);
  const f = await fresh(projectId, d);
  return {
    issueKey: issue.key,
    issueUpdated: issue.updated,
    issueSummary: issue.summary,
    digest: f.assessment.digest,
    verdict: f.assessment.verdict,
    path: { kind: f.path.kind, verdict: f.path.verdict, targetDeploymentId: f.path.targetDeploymentId ?? null },
    adf: f.adf,
    text: adfToText(f.adf),
  };
}

const IN_PROGRESS_POLLS = 5;
const IN_PROGRESS_POLL_MS = 300;
let wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms));
/** Test hook. */
export function __setDecisionWait(fn: (ms: number) => Promise<void>): void {
  wait = fn;
}

function posted(issueKey: string, commentId: string, digest: string, duplicate: boolean) {
  return {
    issueKey,
    commentId,
    digest,
    duplicate,
    commentPath: `/browse/${encodeURIComponent(issueKey)}?focusedCommentId=${encodeURIComponent(commentId)}`,
  };
}

export async function postDecisionR(payload: unknown, ctx: Ctx) {
  const projectId = requireProject(ctx);
  const accountId = requireUser(ctx);
  const d = parseDecision(payload, ctx);
  const p = obj(payload);
  const requestKey = str(p.requestKey, 'requestKey', REQUEST_KEY_RE);
  if (typeof p.issueUpdated !== 'string' || p.issueUpdated.length === 0 || p.issueUpdated.length > 64) {
    throw bad('issueUpdated (from the preview) is required.', 'issueUpdated');
  }

  // 1. Idempotency first: our own comment bumps the issue's `updated`, so a duplicate click must be answered before
  //    the staleness check would reject it.
  const existing = await getDecision(d.issueKey, requestKey);
  if (existing?.state === 'posted' && existing.commentId) return posted(d.issueKey, existing.commentId, existing.digest, true);

  // 2. The issue must be exactly as previewed (also re-checks the caller can still see it).
  const issue = await visibleIssue(projectId, d.issueKey);
  if (issue.updated !== p.issueUpdated) {
    throw new AppError('STALE_ISSUE', 'The issue changed since your preview. Preview the decision again.');
  }

  // 3. The verdict must be unchanged.
  const f = await fresh(projectId, d);

  // 4. Claim the requestKey; a concurrent duplicate waits briefly for the winner's comment id.
  const at = new Date().toISOString();
  if (!(await claimDecision(d.issueKey, requestKey, { state: 'posting', digest: f.assessment.digest, at, by: accountId }, Date.now()))) {
    for (let i = 0; i < IN_PROGRESS_POLLS; i++) {
      const rec = await getDecision(d.issueKey, requestKey);
      if (rec?.state === 'posted' && rec.commentId) return posted(d.issueKey, rec.commentId, rec.digest, true);
      await wait(IN_PROGRESS_POLL_MS);
    }
    throw new AppError('DECISION_IN_PROGRESS', 'This decision is still being posted. Check the issue in a moment.');
  }

  let commentId: string;
  try {
    commentId = (await addComment('user', d.issueKey, f.adf)).id;
  } catch (e) {
    await releaseDecision(d.issueKey, requestKey).catch(() => undefined);
    throw e;
  }
  await completeDecision(d.issueKey, requestKey, { state: 'posted', digest: f.assessment.digest, at, by: accountId, commentId });
  return posted(d.issueKey, commentId, f.assessment.digest, false);
}
