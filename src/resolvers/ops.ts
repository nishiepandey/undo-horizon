// Ledger operations shared by resolvers, the MCP actions and the CI web trigger: engine calls wrapped with input
// checks, horizons per service, and live Jira issue chips (asUser; 401/403/404 -> hidden without leaking the summary).
import { assess, undoHorizon, validateDeployment, validateLedger } from '../engine';
import type { Assessment, Deployment, UndoHorizon, ValidationIssue } from '../engine/types';
import { getIssue, ISSUE_KEY_RE, UserRef } from '../jira/api';
import { errInfo } from '../util/errinfo';
import { AppError, invalid, refId } from './envelope';

export function findDeployment(deployments: Deployment[], id: string): Deployment | undefined {
  return deployments.find((d) => d.id === id);
}

/** Runs the engine for "undo `undoDeploymentId` of `service`". NOT_FOUND / INVALID instead of engine exceptions. */
export function assessIn(deployments: Deployment[], service: string, undoDeploymentId: string): Assessment {
  const undo = findDeployment(deployments, undoDeploymentId);
  if (!undo) throw new AppError('NOT_FOUND', `Deploy ${undoDeploymentId} is not in this ledger. Reload the ledger.`);
  if (undo.service !== service) {
    throw new AppError('INVALID', `Deploy ${undoDeploymentId} belongs to ${undo.service}, not ${service}.`, {
      issues: [{ path: 'service', message: `Deploy ${undoDeploymentId} belongs to ${undo.service}.` }],
    });
  }
  try {
    return assess(deployments, { service, undoDeploymentId });
  } catch (e) {
    const req = requestIssues(e);
    if (req) throw invalid(req);
    const ref = refId();
    console.error(`[undo-horizon] engine assess failed ref=${ref} ${errInfo(e)}`);
    throw new AppError('INTERNAL', `Undo Horizon could not assess this rollback (ref ${ref}).`, { ref });
  }
}

/** The engine's AssessRequestError (a validation error about the request/ledger), duck-typed. */
function requestIssues(e: unknown): ValidationIssue[] | null {
  const x = e as { name?: unknown; issues?: unknown };
  return x && x.name === 'AssessRequestError' && Array.isArray(x.issues) ? (x.issues as ValidationIssue[]) : null;
}

export function servicesOf(deployments: Deployment[]): string[] {
  return [...new Set(deployments.map((d) => d.service))].sort();
}

/** Horizon per service (all services when `service` is omitted). A failing service is reported, not fatal. */
export function horizonsIn(deployments: Deployment[], service?: string): { horizons: UndoHorizon[]; failed: string[] } {
  const services = service ? [service] : servicesOf(deployments);
  const horizons: UndoHorizon[] = [];
  const failed: string[] = [];
  for (const s of services) {
    if (!deployments.some((d) => d.service === s)) continue;
    try {
      horizons.push(undoHorizon(deployments, s));
    } catch (e) {
      console.error(`[undo-horizon] engine undoHorizon failed ${errInfo(e)}`);
      failed.push(s);
    }
  }
  return { horizons, failed };
}

function issuesOf(v: { ok: false; issues: ValidationIssue[] }, prefix = ''): AppError {
  return invalid(v.issues.map((i) => ({ path: prefix + i.path, message: i.message })));
}

/** Validates one deployment, then the whole ledger with it applied (replace by id, or append). */
export function applyUpsert(current: Deployment[], input: unknown): { next: Deployment[]; deployment: Deployment; replaced: boolean } {
  const one = validateDeployment(input);
  if (!one.ok) throw issuesOf(one, 'deployment.');
  const deployment = one.value;
  const idx = current.findIndex((d) => d.id === deployment.id);
  const next = idx >= 0 ? current.map((d, i) => (i === idx ? deployment : d)) : [...current, deployment];
  const all = validateLedger(next);
  if (!all.ok) throw issuesOf(all, 'ledger.');
  return { next: all.value, deployment, replaced: idx >= 0 };
}

export function applyDelete(current: Deployment[], id: string): Deployment[] {
  if (!findDeployment(current, id)) throw new AppError('NOT_FOUND', `Deploy ${id} is not in this ledger. Reload the ledger.`);
  const next = current.filter((d) => d.id !== id);
  const all = validateLedger(next);
  if (!all.ok) throw issuesOf(all, 'ledger.');
  return all.value;
}

// ---------------- live Jira issue chips ----------------

export type IssueChip =
  | { summary: string; status: string; assignee: UserRef | null; updated: string }
  | { hidden: true }
  | { unavailable: true };

export const MAX_CHIPS = 25;
const CHIP_CONCURRENCY = 5;

/** Issue keys an assessment refers to, reasons first, de-duplicated, valid keys only. */
export function issueKeysOf(a: Assessment, extra: string[] = []): string[] {
  const keys = [...a.reasons.map((r) => r.issueKey ?? ''), ...extra];
  return [...new Set(keys.filter((k) => ISSUE_KEY_RE.test(k)))];
}

/**
 * Fetches issues asUser. 401/403/404 -> {hidden:true} and counted in hiddenCount (the summary is never returned);
 * any other failure -> {unavailable:true}. 429 is retried inside the client (bounded backoff).
 */
export async function issueChips(keys: string[]): Promise<{ issues: Record<string, IssueChip>; hiddenCount: number; truncated: boolean }> {
  const wanted = [...new Set(keys)].slice(0, MAX_CHIPS);
  const issues: Record<string, IssueChip> = {};
  let hiddenCount = 0;
  let next = 0;
  const worker = async () => {
    while (next < wanted.length) {
      const key = wanted[next++]!;
      try {
        const i = await getIssue('user', key);
        if (!i) {
          issues[key] = { hidden: true };
          hiddenCount++;
        } else issues[key] = { summary: i.summary, status: i.status, assignee: i.assignee, updated: i.updated };
      } catch {
        issues[key] = { unavailable: true };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CHIP_CONCURRENCY, wanted.length) }, worker));
  return { issues, hiddenCount, truncated: new Set(keys).size > wanted.length };
}
