// and Forge sends the matching manifest output, so no app data leaves through this endpoint (Runs on Atlassian).
// Because static bodies cannot carry {id, revision} or the validation issues, the outcome of every authenticated
// delivery (id, revision, or validation paths/messages) is stored in ci-last:<projectId> and shown to project admins
// in the CI setup panel.
//
// POST <url>?project=KEY   Authorization: Bearer <token>   body: one Deployment as JSON (source is set to "ci")
// Order of checks: size -> method -> project param -> token (unknown project and bad token both answer 401, so the
// endpoint is no oracle for project keys) -> JSON -> validation -> duplicate -> CAS append.
// Never logs the body; logs outcome, ids and hashes only.
import { LIMITS } from '../engine/types';
import { getProject, PROJECT_KEY_RE } from '../jira/api';
import { refId } from '../resolvers/envelope';
import { applyUpsert } from '../resolvers/ops';
import { AppError } from '../resolvers/envelope';
import { commitLedger, putCiLast, StaleRevisionError } from '../storage/store';
import { verifyToken } from '../storage/token';
import { errInfo } from '../util/errinfo';

export type OutputKey =
  | 'created'
  | 'bad-request'
  | 'invalid'
  | 'unauthorized'
  | 'conflict'
  | 'too-large'
  | 'ledger-full'
  | 'busy'
  | 'server-error';

export const MAX_BODY_BYTES = 1024 * 1024;
const CAS_ATTEMPTS = 3;

export interface IngestRequest {
  method?: string;
  body?: string;
  headers?: Record<string, string[] | string | undefined>;
  queryParameters?: Record<string, string[] | undefined>;
}

function header(req: IngestRequest, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    if (k.toLowerCase() === wanted) return Array.isArray(v) ? v[0] : v;
  }
  return undefined;
}

function bearer(req: IngestRequest): string | undefined {
  const h = header(req, 'authorization');
  const m = h ? /^Bearer\s+(\S+)$/i.exec(h.trim()) : null;
  return m?.[1];
}

class Outcome extends Error {
  constructor(public readonly key: OutputKey) {
    super(key);
  }
}

export interface IngestResult {
  outputKey: OutputKey;
  deploymentId?: string;
  revision?: number;
}

export async function handleIngest(req: IngestRequest): Promise<IngestResult> {
  const raw = typeof req.body === 'string' ? req.body : '';
  if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) return { outputKey: 'too-large' };
  if ((req.method ?? '').toUpperCase() !== 'POST') return { outputKey: 'bad-request' };
  const projectKey = req.queryParameters?.project?.[0];
  if (!projectKey || !PROJECT_KEY_RE.test(projectKey)) return { outputKey: 'bad-request' };

  const project = await getProject('app', projectKey);
  const authed = await verifyToken(project?.id ?? 'none', bearer(req));
  if (!project || !authed) return { outputKey: 'unauthorized' };
  const projectId = project.id;
  const at = new Date().toISOString();

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    body = parsed as Record<string, unknown>;
  } catch {
    await putCiLast(projectId, { at, outcome: 'bad-request', issues: [{ path: '', message: 'Body is not a JSON object.' }] });
    return { outputKey: 'bad-request' };
  }
  const input = { ...body, source: 'ci', recordedBy: 'ci' };
  const id = typeof body.id === 'string' ? body.id.slice(0, 64) : undefined;

  for (let attempt = 1; ; attempt++) {
    try {
      const snap = await commitLedger({ source: 'ledger', projectId }, 'current', { by: 'ci', at, action: 'ingest', deploymentId: id }, (cur) => {
        if (id && cur.some((d) => d.id === id)) throw new Outcome('conflict');
        if (cur.some((d) => d.service === body.service && d.seq === body.seq)) throw new Outcome('conflict');
        if (cur.length >= LIMITS.deploymentsPerLedger) throw new Outcome('ledger-full');
        return applyUpsert(cur, input).next;
      });
      await putCiLast(projectId, { at, outcome: 'created', deploymentId: id, revision: snap.revision });
      return { outputKey: 'created', deploymentId: id, revision: snap.revision };
    } catch (e) {
      if (e instanceof Outcome) {
        const message =
          e.key === 'conflict'
            ? 'A deploy with this id, or this service and seq, is already in the ledger.'
            : `The ledger already holds ${LIMITS.deploymentsPerLedger} deploys. Delete old ones first.`;
        await putCiLast(projectId, { at, outcome: e.key, deploymentId: id, issues: [{ path: e.key === 'conflict' ? 'id' : '', message }] });
        return { outputKey: e.key };
      }
      if (e instanceof AppError && e.code === 'INVALID') {
        const issues = (e.extra.issues ?? []).slice(0, 10).map((i) => ({ path: i.path.slice(0, 120), message: i.message.slice(0, 200) }));
        await putCiLast(projectId, { at, outcome: 'invalid', deploymentId: id, issues });
        return { outputKey: 'invalid' };
      }
      if (e instanceof StaleRevisionError && attempt < CAS_ATTEMPTS) continue;
      if (e instanceof StaleRevisionError) {
        await putCiLast(projectId, { at, outcome: 'busy', deploymentId: id });
        return { outputKey: 'busy' };
      }
      throw e;
    }
  }
}

export async function ingest(req: IngestRequest, _context?: unknown): Promise<{ outputKey: OutputKey }> {
  try {
    const r = await handleIngest(req);
    console.log(`[undo-horizon] ingest outcome=${r.outputKey}${r.revision ? ` revision=${r.revision}` : ''}`);
    return { outputKey: r.outputKey };
  } catch (e) {
    const ref = refId();
    console.error(`[undo-horizon] ingest failed ref=${ref} ${errInfo(e)}`);
    return { outputKey: 'server-error' };
  }
}
