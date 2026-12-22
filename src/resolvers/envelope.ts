// ref and error type/code only (util/errinfo), never with payload, issue text or SQL.
import { randomBytes } from 'node:crypto';
import { JiraError } from '../jira/client';
import { StaleRevisionError } from '../storage/store';
import { errInfo } from '../util/errinfo';

export type ErrorCode =
  | 'STALE_REVISION'
  | 'STALE_ISSUE'
  | 'STALE_ASSESSMENT'
  | 'DECISION_IN_PROGRESS'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'INVALID'
  | 'CONFLICT'
  | 'INTERNAL';

export interface ErrorBody {
  code: ErrorCode;
  message: string;
  /** STALE_REVISION: the revision now stored (the UI offers "Ledger changed — reload"). */
  currentRevision?: number;
  /** INVALID: one entry per rejected field. */
  issues?: { path: string; message: string }[];
  /** Correlation id for INTERNAL / Jira errors, also in the log line. */
  ref?: string;
}

export type Envelope<T> = { ok: true; data: T } | { ok: false; error: ErrorBody };

export class AppError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly extra: Partial<ErrorBody> = {},
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export function ok<T>(data: T): Envelope<T> {
  return { ok: true, data };
}

export function refId(): string {
  return randomBytes(6).toString('hex');
}

export function staleRevision(currentRevision: number): AppError {
  return new AppError('STALE_REVISION', 'Ledger changed — reload to see the latest deploys.', { currentRevision });
}

export function toEnvelope(fn: string, e: unknown): Envelope<never> {
  if (e instanceof AppError) return { ok: false, error: { code: e.code, message: e.message, ...e.extra } };
  if (e instanceof StaleRevisionError) {
    const s = staleRevision(e.currentRevision);
    return { ok: false, error: { code: s.code, message: s.message, ...s.extra } };
  }
  const ref = refId();
  if (e instanceof JiraError) {
    console.warn(`[undo-horizon] ${fn} jira status=${e.status} ref=${ref}`);
    if (e.status === 429) return { ok: false, error: { code: 'INTERNAL', message: 'Jira is rate limiting requests. Try again in a minute.', ref } };
    if (e.status === 400 && e.what.startsWith('validate')) {
      const field = e.what.slice(9);
      return { ok: false, error: { code: 'INVALID', message: `Invalid ${field}.`, issues: [{ path: field, message: `Invalid ${field}.` }], ref } };
    }
    if (e.status === 403 || e.status === 401) return { ok: false, error: { code: 'FORBIDDEN', message: `You don't have permission to ${e.what} in Jira.`, ref } };
    if (e.status === 404) return { ok: false, error: { code: 'NOT_FOUND', message: `Jira could not ${e.what}: not found.`, ref } };
    const detail = e.detail ? ` Jira said: ${e.detail}` : '';
    return { ok: false, error: { code: 'INTERNAL', message: `Jira could not ${e.what} (HTTP ${e.status}).${detail}`, ref } };
  }
  console.error(`[undo-horizon] ${fn} internal ref=${ref} ${errInfo(e)}`);
  return { ok: false, error: { code: 'INTERNAL', message: `Something went wrong (ref ${ref}). Try again.`, ref } };
}

/** INVALID with issues[]; `path` names the payload field. */
export function bad(message: string, path = ''): AppError {
  return new AppError('INVALID', message, { issues: [{ path, message }] });
}

export function invalid(issues: { path: string; message: string }[]): AppError {
  const shown = issues.slice(0, 50);
  return new AppError('INVALID', shown.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).slice(0, 5).join(' '), { issues: shown });
}
