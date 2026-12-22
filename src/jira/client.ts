// Thin Jira REST client over @forge/api with explicit actor, bounded 429 backoff and JSON parsing.
// capped at 4 s). Never logs request or response bodies.
import { asApp, asUser, Route } from '@forge/api';

export type Actor = 'user' | 'app';

export class JiraError extends Error {
  constructor(
    public readonly status: number,
    public readonly what: string,
    public readonly detail?: string,
  ) {
    super(`Jira ${what} failed with HTTP ${status}`);
    this.name = 'JiraError';
  }
}

export interface JiraResult<T = any> {
  status: number;
  ok: boolean;
  body: T;
}

/** Total attempts: the first request plus three 429 retries. */
export const MAX_ATTEMPTS = 4;
export const BACKOFF_MS = [250, 500, 1000] as const;
const MAX_WAIT_MS = 4000;

let sleepImpl: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms));
/** Test hook: replace the backoff sleep. */
export function __setSleep(fn: (ms: number) => Promise<void>): void {
  sleepImpl = fn;
}

export function retryAfterMs(res: { headers?: { get?: (n: string) => string | null } }, attempt: number): number {
  const header = res.headers?.get?.('Retry-After');
  const secs = header ? Number(header) : NaN;
  const base = Number.isFinite(secs) && secs >= 0 ? secs * 1000 : BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)]!;
  return Math.min(base, MAX_WAIT_MS);
}

export interface JiraInit {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  json?: unknown;
}

/** Calls Jira as the given actor. Returns status + parsed body; callers decide what a non-2xx means. */
export async function jira<T = any>(actor: Actor, path: Route, init: JiraInit = {}): Promise<JiraResult<T>> {
  const client = actor === 'user' ? asUser() : asApp();
  const headers: Record<string, string> = { Accept: 'application/json' };
  let body: string | undefined;
  if (init.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(init.json);
  }
  for (let attempt = 1; ; attempt++) {
    const res = await client.requestJira(path, { method: init.method ?? 'GET', headers, body });
    if (res.status === 429 && attempt < MAX_ATTEMPTS) {
      await sleepImpl(retryAfterMs(res, attempt));
      continue;
    }
    let parsed: any = null;
    if (res.status !== 204) {
      const text = await res.text();
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
      }
    }
    return { status: res.status, ok: res.status >= 200 && res.status < 300, body: parsed as T };
  }
}

/** Like jira() but throws JiraError on any non-2xx. */
export async function jiraOk<T = any>(actor: Actor, path: Route, what: string, init: JiraInit = {}): Promise<T> {
  const res = await jira<T>(actor, path, init);
  if (!res.ok) throw new JiraError(res.status, what, firstErrorMessage(res.body));
  return res.body;
}

/** Extracts Jira's first error message (field errors or errorMessages) for user-facing errors. Never logged. */
export function firstErrorMessage(body: any): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  if (Array.isArray(body.errorMessages) && body.errorMessages.length) return String(body.errorMessages[0]).slice(0, 300);
  if (body.errors && typeof body.errors === 'object') {
    const k = Object.keys(body.errors)[0];
    if (k) return `${k}: ${String(body.errors[k]).slice(0, 300)}`;
  }
  return undefined;
}
