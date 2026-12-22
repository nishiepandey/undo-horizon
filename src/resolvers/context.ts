// Request context helpers: never trust project/issue ids from the payload over the module context.
import { AppError, bad } from './envelope';
import type { LedgerSource } from '../storage/store';

export interface Ctx {
  accountId: string;
  projectId?: string;
  projectKey?: string;
  issueKey?: string;
  extensionType?: string;
}

export function ctxOf(context: any): Ctx {
  const ext = context?.extension ?? {};
  const projectId = ext.project?.id;
  const ctx: Ctx = { accountId: String(context?.accountId ?? '') };
  if (projectId !== undefined && projectId !== null && String(projectId) !== '') ctx.projectId = String(projectId);
  if (ext.project?.key) ctx.projectKey = String(ext.project.key);
  if (ext.issue?.key) ctx.issueKey = String(ext.issue.key);
  if (ext.type) ctx.extensionType = String(ext.type);
  return ctx;
}

export function requireUser(ctx: Ctx): string {
  if (!ctx.accountId) throw new AppError('FORBIDDEN', 'Sign in to Jira to use Undo Horizon.');
  return ctx.accountId;
}

export function requireProject(ctx: Ctx): string {
  requireUser(ctx);
  if (!ctx.projectId || !/^[1-9][0-9]{0,18}$/.test(ctx.projectId)) {
    throw new AppError('INVALID', 'Open Undo Horizon from a project page or an issue.', {
      issues: [{ path: 'context.extension.project', message: 'No project in context.' }],
    });
  }
  return ctx.projectId;
}

export function obj(payload: unknown): Record<string, unknown> {
  return payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, unknown>) : {};
}

// ---- untrusted input patterns (types.ts) ----
export const SERVICE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const DEPLOYMENT_ID_RE = /^[A-Za-z0-9._#:-]{1,64}$/;
export const DIGEST_RE = /^[0-9a-f]{64}$/;
export const REQUEST_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const MAX_NOTE_CHARS = 1000;

export function str(v: unknown, path: string, re: RegExp, what = path): string {
  if (typeof v !== 'string' || !re.test(v)) throw bad(`${what} is missing or not in the expected format.`, path);
  return v;
}

export function parseSource(v: unknown): LedgerSource {
  if (v === undefined || v === null || v === 'ledger') return 'ledger';
  if (v === 'sample' || v === 'sandbox') return 'sample';
  throw bad('source must be "ledger" or "sample".', 'source');
}

export function parseRevision(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw bad('expectedRevision must be a non-negative integer.', 'expectedRevision');
  return v;
}

export function parseNote(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw bad('note must be text.', 'note');
  if (v.length > MAX_NOTE_CHARS) throw bad(`note is limited to ${MAX_NOTE_CHARS} characters.`, 'note');
  return v;
}
