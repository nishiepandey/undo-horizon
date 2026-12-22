// Every resolver returns {ok:true,data} or {ok:false,error:{code,message}}. This module never throws:
// transport failures are folded into the same envelope with code "NETWORK".
import type { Assessment, Deployment, PathKind, UndoHorizon, ValidationIssue, Verdict } from '@engine/types';

export type Source = 'ledger' | 'sample';

export type ApiErrorCode =
  | 'STALE_REVISION'
  | 'STALE_ISSUE'
  | 'STALE_ASSESSMENT'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'INVALID'
  | 'CONFLICT'
  | 'NETWORK'
  | 'INTERNAL'
  | (string & {});

export interface ApiError {
  code: ApiErrorCode;
  message: string;
  /** Sent with STALE_REVISION: the ledger revision as it is now. */
  currentRevision?: number;
  /** Sent with INVALID when the engine's validator rejected the input. */
  issues?: ValidationIssue[];
}

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };

export interface SampleInfo {
  /** Fix version "Undo Horizon sample". */
  versionId: string;
  versionName: string;
  /** The real Jira issues created for the sample, labelled undo-horizon-sample. */
  issueKeys: string[];
}

export interface CiLastDelivery {
  at: string;
  outcome: string;
  deploymentId?: string;
  revision?: number;
  issues?: { path: string; message: string }[];
}

export interface AppContext {
  projectKey: string;
  projectId: string;
  accountId: string;
  isProjectAdmin: boolean;
  ledgerCount: number;
  /** Deploys in the project's sample ledger (resolver also sends it as sampleCount). */
  sandboxCount: number;
  sampleCount?: number;
  /** Admin only. */
  webtriggerUrl?: string;
  /** Admin only: whether a CI token has been issued. */
  ciTokenConfigured?: boolean;
  engineVersion: string;
  /** Jira sample objects created by createSample, if any. */
  sample?: SampleInfo | null;
  /** Admin only: what the CI web trigger last received (it answers callers with static bodies only). */
  ciLastDelivery?: CiLastDelivery | null;
}

export interface LedgerData {
  revision: number;
  deployments: Deployment[];
  /** Optional: when the resolver computes horizons, the UI shows those instead of computing them. */
  horizons?: UndoHorizon[];
}

export type IssueInfo =
  | { summary: string; status: string; assignee: string | { accountId?: string; displayName: string } | null; updated: string }
  /** 401/403/404 for the caller: nothing about the issue is shown. */
  | { hidden: true }
  /** Sandbox placeholder keys (SAMPLE-n); never fetched. */
  | { sample: true }
  /** Jira kept rate-limiting or failed; the verdict is unaffected. */
  | { unavailable: true };

export interface AssessData {
  assessment: Assessment;
  issues: Record<string, IssueInfo>;
  hiddenCount: number;
  /** The ledger revision the assessment was computed from. */
  revision?: number;
}

export interface DecisionChoice {
  source: Source;
  service: string;
  undoDeploymentId: string;
  /** One of the assessment's path kinds. The server re-assesses; it never trusts client text. */
  path: PathKind;
  targetDeploymentId?: string;
}

export interface PreviewDecisionInput {
  issueKey: string;
  digest: string;
  choice: DecisionChoice;
  note?: string;
}

export interface PreviewDecisionData {
  issueKey: string;
  issueUpdated: string;
  digest: string;
  verdict: Verdict;
  /** Plain-text rendering of the ADF comment exactly as it will be posted. */
  text: string;
}

export interface PostDecisionInput extends PreviewDecisionInput {
  requestKey: string;
  issueUpdated: string;
}

export interface PostDecisionData {
  issueKey: string;
  commentId: string;
  digest: string;
  /** True when this requestKey had already been posted (a repeated click). */
  duplicate: boolean;
  /** Jira-relative link to the comment. */
  commentPath?: string;
}

export interface WriteResult {
  revision: number;
  deployments?: Deployment[];
  horizons?: UndoHorizon[];
}

export interface CiToken {
  /** Shown once. Only its hash is stored. */
  token: string;
  webtriggerUrl?: string;
  createdAt?: string;
}

export interface Api {
  getContext(): Promise<ApiResult<AppContext>>;
  listDeployments(input: { source: Source }): Promise<ApiResult<LedgerData>>;
  loadSandbox(): Promise<ApiResult<LedgerData>>;
  resetSandbox(): Promise<ApiResult<unknown>>;
  /** Restores the sample deploys after edits; Jira issues are untouched. */
  resetSample(input: { confirm: true }): Promise<ApiResult<unknown>>;
  /** Returns the new head: {revision} (old shape) or {revision, deployments, horizons?} (new shape). */
  upsertDeployment(input: { source: Source; deployment: unknown; expectedRevision: number }): Promise<ApiResult<WriteResult>>;
  deleteDeployment(input: { source: Source; id: string; expectedRevision: number }): Promise<ApiResult<WriteResult>>;
  assess(input: { source: Source; service: string; undoDeploymentId: string }): Promise<ApiResult<AssessData>>;
  previewDecision(input: PreviewDecisionInput): Promise<ApiResult<PreviewDecisionData>>;
  postDecision(input: PostDecisionInput): Promise<ApiResult<PostDecisionData>>;
  rotateCiToken(): Promise<ApiResult<CiToken>>;
  createSample(input: { confirm: true }): Promise<ApiResult<SampleInfo>>;
  removeSample(input: { confirm: true }): Promise<ApiResult<unknown>>;
}

/** The transport: @forge/bridge `invoke` in Forge, an in-browser backend in the dev harness. */
export type Invoke = (functionKey: string, payload?: Record<string, unknown>) => Promise<unknown>;

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/** Accept the documented envelope; anything else is a protocol error, never a silent success. */
export function toResult<T>(raw: unknown, normalize?: (data: unknown) => T): ApiResult<T> {
  if (isRecord(raw) && raw.ok === true) {
    try {
      return { ok: true, data: normalize ? normalize(raw.data) : (raw.data as T) };
    } catch (e) {
      return { ok: false, error: { code: 'INTERNAL', message: `Unexpected response shape: ${String(e)}` } };
    }
  }
  if (isRecord(raw) && raw.ok === false && isRecord(raw.error)) {
    const err = raw.error;
    const current = err.currentRevision ?? err.current ?? err.revision;
    return {
      ok: false,
      error: {
        code: typeof err.code === 'string' ? err.code : 'INTERNAL',
        message: typeof err.message === 'string' && err.message ? err.message : 'Something went wrong.',
        currentRevision: typeof current === 'number' ? current : undefined,
        issues: Array.isArray(err.issues) ? (err.issues as ValidationIssue[]) : undefined,
      },
    };
  }
  return { ok: false, error: { code: 'INTERNAL', message: 'The app returned an unexpected response.' } };
}

function normalizeLedger(data: unknown): LedgerData {
  if (!isRecord(data) || !Array.isArray(data.deployments)) throw new Error('expected {revision, deployments}');
  return {
    revision: typeof data.revision === 'number' ? data.revision : 0,
    deployments: data.deployments as Deployment[],
    ...(Array.isArray(data.horizons) ? { horizons: data.horizons as UndoHorizon[] } : {}),
  };
}

function normalizeAssess(data: unknown): AssessData {
  if (!isRecord(data) || !isRecord(data.assessment)) throw new Error('expected {assessment}');
  return {
    assessment: data.assessment as unknown as Assessment,
    issues: isRecord(data.issues) ? (data.issues as Record<string, IssueInfo>) : {},
    hiddenCount: typeof data.hiddenCount === 'number' ? data.hiddenCount : 0,
    ...(typeof data.revision === 'number' ? { revision: data.revision } : {}),
  };
}

export function createApi(invoke: Invoke): Api {
  async function call<T>(name: string, payload?: Record<string, unknown>, normalize?: (d: unknown) => T): Promise<ApiResult<T>> {
    try {
      return toResult<T>(await invoke(name, payload), normalize);
    } catch (e) {
      const message = e instanceof Error && e.message ? e.message : 'Could not reach Undo Horizon.';
      return { ok: false, error: { code: 'NETWORK', message } };
    }
  }
  return {
    getContext: () => call('getContext'),
    listDeployments: (i) => call('listDeployments', { withHorizons: true, ...i }, normalizeLedger),
    loadSandbox: () => call('loadSandbox', {}, normalizeLedger),
    resetSandbox: () => call('resetSandbox'),
    resetSample: (i) => call('resetSample', { ...i }),
    upsertDeployment: (i) => call('upsertDeployment', { ...i }),
    deleteDeployment: (i) => call('deleteDeployment', { ...i }),
    assess: (i) => call('assess', { ...i }, normalizeAssess),
    previewDecision: (i) => call('previewDecision', { ...i }),
    postDecision: (i) => call('postDecision', { ...i }),
    rotateCiToken: () => call('rotateCiToken'),
    createSample: (i) => call('createSample', { ...i }),
    removeSample: (i) => call('removeSample', { ...i }),
  };
}
