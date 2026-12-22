//
// Ledgers. One ledger per scope: `ledger:<projectId>` (CI + manual deploys) and `sample:<projectId>` (the project's
// up to 50 x 64 KiB of SQL, so a ledger is split into:
//   entity `ledger-head`, key head:<scope>        {projectId, scope, revision, entries:[{id,service,seq,sha,parts}], ...}
//   plain KVS  body:<scope>:<sha>:<i>             chunk i of one deployment's JSON (content-addressed, immutable)
// Compare-and-set: the head is written in a transaction whose `set` carries the condition revision == expected
// (first write: revision notExists), together with one `audit-entry` row, so a ledger change and its audit line
// commit atomically. A losing writer gets StaleRevisionError(currentRevision). Bodies are written before the head and
// garbage-collected after it; readers retry once if a concurrent GC removed a chunk they were about to read.
//
// Other keys (plain KVS unless noted):
//   ci-token:<projectId>             KVS secret {hash, createdAt, createdBy}   (sha256 of the token; plaintext shown once)
//   ci-last:<projectId>              last CI delivery outcome (no body content; validation paths/messages only)
//   uh-sample:<projectId>            the Jira items createSample made (fix version + 4 labelled issues)
//
// is de-duplicated and chunked to BATCH.
import { createHash } from 'node:crypto';
import { kvs, Filter, FilterConditions } from '@forge/kvs';
import type { Deployment } from '../engine/types';

export const HEAD_ENTITY = 'ledger-head';
export const AUDIT_ENTITY = 'audit-entry';
/** KVS batch limit is 25 keys (https://developer.atlassian.com/platform/forge/storage-reference/entities-batch/). */
export const BATCH = 20;
/** Worst case 6 bytes per char after JSON escaping -> 192 KiB < 240 KiB per value. */
export const CHUNK_CHARS = 32_768;

export type LedgerSource = 'ledger' | 'sample';
export interface Scope {
  source: LedgerSource;
  projectId: string;
}

const PROJECT_ID_RE = /^[1-9][0-9]{0,18}$/;

export function scopeKey(s: Scope): string {
  if (!PROJECT_ID_RE.test(s.projectId)) throw new Error('scopeKey: invalid project id');
  if (s.source !== 'ledger' && s.source !== 'sample') throw new Error('scopeKey: invalid source');
  return `${s.source}:${s.projectId}`;
}

export const keys = {
  head: (s: Scope) => `head:${scopeKey(s)}`,
  headCopy: (s: Scope) => `headcopy:${scopeKey(s)}`,
  chunk: (s: Scope, sha: string, i: number) => `body:${scopeKey(s)}:${sha}:${i}`,
  audit: (projectId: string, day: string, source: LedgerSource, revision: number) => `audit:${projectId}:${day}:${source}:${revision}`,
  ciToken: (projectId: string) => `ci-token:${projectId}`,
  ciLast: (projectId: string) => `ci-last:${projectId}`,
  decision: (issueKey: string, requestKey: string) => `decision:${issueKey}:${requestKey}`,
  sample: (projectId: string) => `uh-sample:${projectId}`,
};

export function dedupe<T>(xs: T[], keyOf: (x: T) => string = (x) => String(x)): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const x of xs) {
    const k = keyOf(x);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(x);
  }
  return out;
}

function chunk<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

// ---------------- ledger ----------------

export interface HeadEntry {
  id: string;
  service: string;
  seq: number;
  sha: string;
  parts: number;
}

interface HeadRow {
  projectId: string;
  scope: string;
  revision: number;
  entries: HeadEntry[];
  updatedAt: string;
  updatedBy: string;
  /**
   * Bodies that stopped being referenced, with the revision at which they did. They are deleted only once they have
   */
  retired?: (HeadEntry & { at: number })[];
}

export const RETIRE_AFTER = 3;

export interface LedgerSnapshot {
  revision: number;
  deployments: Deployment[];
  updatedAt: string | null;
  /** Present (true) only when storage still returned a revision below the caller's minRevision after retries. */
  stale?: boolean;
}

export class StaleRevisionError extends Error {
  constructor(public readonly currentRevision: number) {
    super('Ledger revision changed');
    this.name = 'StaleRevisionError';
  }
}

export class IncompleteLedgerError extends Error {
  constructor() {
    super('Stored ledger is incomplete');
    this.name = 'IncompleteLedgerError';
  }
}

function validHead(row: HeadRow | undefined | null): HeadRow | undefined {
  if (!row) return undefined;
  if (typeof row.revision !== 'number' || !Array.isArray(row.entries)) throw new IncompleteLedgerError();
  return row;
}

/**
 * returned an older revision. The head is therefore written twice in the same transaction: to the `ledger-head`
 * entity and to a plain-KVS copy (`headcopy:<scope>`); a read takes whichever copy has the higher revision.
 */
async function getHead(scope: Scope): Promise<HeadRow | undefined> {
  const [ent, copy] = await Promise.all([
    kvs.entity<HeadRow>(HEAD_ENTITY).get(keys.head(scope)),
    kvs.get<HeadRow>(keys.headCopy(scope)),
  ]);
  const a = validHead(ent);
  const b = validHead(copy);
  if (a && b) return b.revision > a.revision ? b : a;
  return a ?? b;
}

let readWait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms));
/** Test hook. */
export function __setReadWait(fn: (ms: number) => Promise<void>): void {
  readWait = fn;
}
/** Waits before re-reading a head that is older than the caller's known revision (150, 300, 450 ms). */
export const MONOTONIC_RETRIES = 3;

export function serialise(d: Deployment): { sha: string; parts: string[] } {
  const json = JSON.stringify(d);
  const sha = createHash('sha256').update(json, 'utf8').digest('hex');
  const parts: string[] = [];
  for (let i = 0; i < json.length; i += CHUNK_CHARS) parts.push(json.slice(i, i + CHUNK_CHARS));
  if (parts.length === 0) parts.push('');
  return { sha, parts };
}

async function readBodies(scope: Scope, head: HeadRow | undefined): Promise<Deployment[]> {
  if (!head || head.entries.length === 0) return [];
  const wanted = dedupe(head.entries.flatMap((e) => Array.from({ length: e.parts }, (_, i) => keys.chunk(scope, e.sha, i))));
  const values = new Map<string, unknown>();
  for (const part of chunk(wanted, BATCH)) {
    const res = await kvs.batchGet<string>(part.map((key) => ({ key })));
    for (const item of res.successfulKeys) values.set(item.key, item.value);
  }
  return head.entries.map((e) => {
    let json = '';
    for (let i = 0; i < e.parts; i++) {
      const v = values.get(keys.chunk(scope, e.sha, i));
      if (typeof v !== 'string') throw new IncompleteLedgerError();
      json += v;
    }
    return JSON.parse(json) as Deployment;
  });
}

/**
 * Reads the ledger. `minRevision` is the revision the caller already knows (e.g. returned by its own write): if storage
 * answers with an older head we wait and re-read (read-your-writes), and if it is still older after MONOTONIC_RETRIES
 * we return it flagged `stale: true` so the UI keeps its newer copy instead of announcing a remote change.
 */
export async function readLedger(scope: Scope, minRevision = 0): Promise<LedgerSnapshot> {
  let lagRetries = 0;
  for (let attempt = 0; ; attempt++) {
    let head = await getHead(scope);
    while ((head?.revision ?? 0) < minRevision && lagRetries < MONOTONIC_RETRIES) {
      lagRetries++;
      await readWait(150 * lagRetries);
      head = await getHead(scope);
    }
    const stale = (head?.revision ?? 0) < minRevision;
    if (stale) console.warn(`[undo-horizon] stale-read scope=${scope.source} have=${head?.revision ?? 0} want=${minRevision}`);
    try {
      const snap: LedgerSnapshot = { revision: head?.revision ?? 0, deployments: await readBodies(scope, head), updatedAt: head?.updatedAt ?? null };
      if (stale) snap.stale = true;
      return snap;
    } catch (e) {
      // A concurrent commit may have garbage-collected a chunk between our head read and body read.
      if (e instanceof IncompleteLedgerError && attempt < 2) continue;
      throw e;
    }
  }
}

/** Revision and size without reading bodies. */
export async function ledgerSummary(scope: Scope): Promise<{ revision: number; count: number; services: string[] }> {
  const head = await getHead(scope);
  return {
    revision: head?.revision ?? 0,
    count: head?.entries.length ?? 0,
    services: dedupe((head?.entries ?? []).map((e) => e.service)).sort(),
  };
}

async function batchSetStrict(items: { key: string; value: string }[]): Promise<void> {
  for (const part of chunk(dedupe(items, (i) => i.key), BATCH)) {
    const res = await kvs.batchSet(part);
    if (res.failedKeys.length > 0) throw new Error('kvs batchSet partially failed');
  }
}

export interface CommitMeta {
  by: string;
  at: string;
  /** e.g. upsert | delete | ingest | sample-create | sample-reset | sample-remove */
  action: string;
  deploymentId?: string;
}

/**
 * Applies `mutate` to the ledger if its revision is still `expectedRevision` ('current' = whatever is stored now).
 * `mutate` may throw (validation, duplicates); nothing is written in that case. Throws StaleRevisionError on a lost race.
 */
export async function commitLedger(
  scope: Scope,
  expectedRevision: number | 'current',
  meta: CommitMeta,
  mutate: (current: Deployment[]) => Deployment[] | Promise<Deployment[]>,
): Promise<LedgerSnapshot> {
  const head = await getHead(scope);
  const current = head?.revision ?? 0;
  if (expectedRevision !== 'current' && expectedRevision !== current) throw new StaleRevisionError(current);
  const before = await readBodies(scope, head);
  const after = await mutate(before);
  const next = current + 1;

  // 1. Bodies first (content-addressed; harmless if the head CAS later loses).
  const known = new Set(head?.entries.map((e) => e.sha) ?? []);
  const entries: HeadEntry[] = [];
  const writes: { key: string; value: string }[] = [];
  for (const d of after) {
    const s = serialise(d);
    entries.push({ id: d.id, service: d.service, seq: d.seq, sha: s.sha, parts: s.parts.length });
    if (!known.has(s.sha)) {
      known.add(s.sha);
      s.parts.forEach((p, i) => writes.push({ key: keys.chunk(scope, s.sha, i), value: p }));
    }
  }
  await batchSetStrict(writes);

  // 2. Head CAS + audit row in one transaction.
  // Delayed GC bookkeeping: newly unreferenced bodies join `retired`; old enough retired bodies are deleted after commit.
  const live = new Set(entries.map((e) => e.sha));
  const retiredBefore = (head?.retired ?? []).filter((r) => !live.has(r.sha));
  const newlyRetired = (head?.entries ?? []).filter((e) => !live.has(e.sha)).map((e) => ({ ...e, at: next }));
  const allRetired = dedupe([...retiredBefore, ...newlyRetired], (r) => r.sha);
  const expired = allRetired.filter((r) => next - r.at >= RETIRE_AFTER);
  const retired = allRetired.filter((r) => next - r.at < RETIRE_AFTER).slice(-200);
  const row: HeadRow = { projectId: scope.projectId, scope: scopeKey(scope), revision: next, entries, updatedAt: meta.at, updatedBy: meta.by, retired };
  const conditions =
    head === undefined
      ? new Filter<HeadRow>().and('revision', FilterConditions.notExists())
      : new Filter<HeadRow>().and('revision', FilterConditions.equalTo(current));
  const day = meta.at.slice(0, 10).replace(/-/g, '');
  const auditKey = keys.audit(scope.projectId, day, scope.source, next);
  const auditRow: Record<string, string | number> = {
    projectId: scope.projectId,
    day,
    at: meta.at,
    by: meta.by.slice(0, 128),
    action: meta.action,
    scope: scope.source,
    revision: next,
  };
  if (meta.deploymentId) auditRow.deploymentId = meta.deploymentId.slice(0, 64);
  try {
    await kvs
      .transact()
      .set(keys.head(scope), row, { entityName: HEAD_ENTITY, conditions })
      .set(keys.headCopy(scope), row)
      .set(auditKey, auditRow, { entityName: AUDIT_ENTITY })
      .execute();
  } catch (e) {
    const now = (await getHead(scope))?.revision ?? 0;
    if (now !== current) throw new StaleRevisionError(now);
    if (head !== undefined) throw e; // not a revision conflict: a real storage failure
    // create with FAIL_IF_EXISTS, then write the audit row (non-atomic on this first-write path only).
    try {
      await kvs.entity<HeadRow>(HEAD_ENTITY).set(keys.head(scope), row, { keyPolicy: 'FAIL_IF_EXISTS' });
    } catch (e2) {
      const after2 = await getHead(scope);
      if (after2) throw new StaleRevisionError(after2.revision);
      throw e2;
    }
    await kvs.set(keys.headCopy(scope), row);
    await kvs.entity<Record<string, string | number>>(AUDIT_ENTITY).set(auditKey, auditRow);
  }

  // 3. Best-effort GC of bodies unreferenced for RETIRE_AFTER revisions.
  const garbage = dedupe(expired.flatMap((e) => Array.from({ length: e.parts }, (_, i) => keys.chunk(scope, e.sha, i))));
  for (const part of chunk(garbage, BATCH)) {
    try {
      await kvs.batchDelete(part.map((key) => ({ key })));
    } catch {
      // Orphaned chunks are unreachable and harmless; the next commit does not retry them.
    }
  }
  return { revision: next, deployments: after, updatedAt: meta.at };
}

// ---------------- CI token + last delivery ----------------

export interface CiTokenRecord {
  hash: string;
  createdAt: string;
  createdBy: string;
}

export async function getCiToken(projectId: string): Promise<CiTokenRecord | undefined> {
  return kvs.getSecret<CiTokenRecord>(keys.ciToken(projectId));
}

export async function putCiToken(projectId: string, rec: CiTokenRecord): Promise<void> {
  await kvs.setSecret(keys.ciToken(projectId), rec);
}

export interface CiLastDelivery {
  at: string;
  outcome: string;
  deploymentId?: string;
  revision?: number;
  /** Validation issues (path + engine message), at most 10. Shown to project admins in CI setup. */
  issues?: { path: string; message: string }[];
}

export async function getCiLast(projectId: string): Promise<CiLastDelivery | undefined> {
  return kvs.get<CiLastDelivery>(keys.ciLast(projectId));
}

export async function putCiLast(projectId: string, rec: CiLastDelivery): Promise<void> {
  await kvs.set(keys.ciLast(projectId), rec);
}


export interface DecisionRecord {
  state: 'posting' | 'posted';
  digest: string;
  at: string;
  by: string;
  commentId?: string;
}

/** A 'posting' claim older than this is considered abandoned (the poster crashed) and may be taken over. */
export const DECISION_CLAIM_STALE_MS = 60_000;

export async function getDecision(issueKey: string, requestKey: string): Promise<DecisionRecord | undefined> {
  return kvs.get<DecisionRecord>(keys.decision(issueKey, requestKey));
}

/** Atomically claims the requestKey. False when another request holds a live claim or already posted. */
export async function claimDecision(issueKey: string, requestKey: string, rec: DecisionRecord, nowMs: number): Promise<boolean> {
  const key = keys.decision(issueKey, requestKey);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await kvs.set(key, rec, { keyPolicy: 'FAIL_IF_EXISTS' });
      return true;
    } catch (e) {
      const existing = await kvs.get<DecisionRecord>(key);
      if (!existing) throw e;
      const age = nowMs - Date.parse(existing.at);
      if (existing.state === 'posting' && Number.isFinite(age) && age > DECISION_CLAIM_STALE_MS && attempt === 0) {
        await kvs.delete(key);
        continue;
      }
      return false;
    }
  }
  return false;
}

export async function completeDecision(issueKey: string, requestKey: string, rec: DecisionRecord): Promise<void> {
  await kvs.set(keys.decision(issueKey, requestKey), rec);
}

export async function releaseDecision(issueKey: string, requestKey: string): Promise<void> {
  await kvs.delete(keys.decision(issueKey, requestKey));
}

// ---------------- sample record ----------------

export interface SampleRecord {
  status: 'creating' | 'ready' | 'partial';
  versionId: string | null;
  /** One created Jira issue per engine SAMPLE_ISSUES placeholder (e.g. SAMPLE-2 -> OPS-12). */
  issues: { placeholder: string; key: string; id: string }[];
  createdBy: string;
  createdAt: string;
}

export async function getSample(projectId: string): Promise<SampleRecord | undefined> {
  return kvs.get<SampleRecord>(keys.sample(projectId));
}

/** Atomically claims the sample slot; false if a sample record already exists. */
export async function claimSample(projectId: string, rec: SampleRecord): Promise<boolean> {
  try {
    await kvs.set(keys.sample(projectId), rec, { keyPolicy: 'FAIL_IF_EXISTS' });
    return true;
  } catch (e) {
    if (await getSample(projectId)) return false;
    throw e;
  }
}

export async function putSample(projectId: string, rec: SampleRecord): Promise<void> {
  await kvs.set(keys.sample(projectId), rec);
}

export async function deleteSample(projectId: string): Promise<void> {
  await kvs.delete(keys.sample(projectId));
}
