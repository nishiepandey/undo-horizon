// Record deployment form state <-> Deployment, plus the live "how would the verdicts change" preview.
// Pure functions so they are unit-tested and shared with the CI tab (curl body generated from the form).
import type { ConfigChange, Deployment, IrreversibleOp, UndoHorizon, ValidationIssue, Verdict } from '@engine/types';
import type { EngineApi } from '../engine';
import type { Source } from '../api';
import { splitList } from '../model';

export type MigrationsMode = 'none' | 'sql' | 'missing';
export type FormatsMode = 'undeclared' | 'none' | 'declared' | 'missing';
export type ConfigMode = 'undeclared' | 'none' | 'list' | 'missing';

export interface Draft {
  /** Set when editing an existing deploy; service and seq are then fixed. */
  originalId?: string;
  service: string;
  seq: string;
  environment: string;
  /** datetime-local value, interpreted as UTC. */
  deployedAt: string;
  issueKeys: string;
  migrationsMode: MigrationsMode;
  migrations: { path: string; sql: string }[];
  formatsMode: FormatsMode;
  reads: string;
  writes: string;
  configMode: ConfigMode;
  config: { key: string; change: ConfigChange['change']; to: string; incompatible: boolean }[];
  flags: { key: string; state: 'on' | 'off'; guards: string }[];
  dependsOn: { deploymentId: string; reason: string }[];
  ops: { id: string; kind: IrreversibleOp['kind']; description: string; issueKey: string }[];
  // Fields kept from an edited deploy that the form does not expose.
  keep?: Pick<Deployment, 'commitRange' | 'recordedBy'>;
}

function utcLocal(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? '' : new Date(t).toISOString().slice(0, 16);
}

export function nextSeq(ledger: Deployment[], service: string): number {
  const seqs = ledger.filter((d) => d.service === service).map((d) => d.seq);
  return seqs.length ? Math.max(...seqs) + 1 : 1;
}

export function emptyDraft(ledger: Deployment[], now: Date, service = ''): Draft {
  const svc = service || ([...ledger].sort((a, b) => b.deployedAt.localeCompare(a.deployedAt))[0]?.service ?? '');
  return {
    service: svc,
    seq: svc ? String(nextSeq(ledger, svc)) : '1',
    environment: 'production',
    deployedAt: now.toISOString().slice(0, 16),
    issueKeys: '',
    migrationsMode: 'none',
    migrations: [],
    formatsMode: 'undeclared',
    reads: '',
    writes: '',
    configMode: 'none',
    config: [],
    flags: [],
    dependsOn: [],
    ops: [],
  };
}

export function draftFrom(d: Deployment): Draft {
  return {
    originalId: d.id,
    service: d.service,
    seq: String(d.seq),
    environment: d.environment,
    deployedAt: utcLocal(d.deployedAt),
    issueKeys: d.issueKeys.join(', '),
    migrationsMode: d.migrations === null ? 'missing' : d.migrations.length ? 'sql' : 'none',
    migrations: (d.migrations ?? []).map((m) => ({ ...m })),
    formatsMode: d.formats === null ? 'missing' : d.formats === undefined ? 'undeclared' : d.formats.reads.length || d.formats.writes.length ? 'declared' : 'none',
    reads: d.formats?.reads.join(', ') ?? '',
    writes: d.formats?.writes.join(', ') ?? '',
    configMode: d.config === null ? 'missing' : d.config === undefined ? 'undeclared' : d.config.length ? 'list' : 'none',
    config: (d.config ?? []).map((c) => ({ key: c.key, change: c.change, to: c.to ?? '', incompatible: !!c.incompatible })),
    flags: d.flags.map((f) => ({ key: f.key, state: f.state, guards: f.guards.join(', ') })),
    dependsOn: d.dependsOn.map((x) => ({ deploymentId: x.deploymentId, reason: x.reason ?? '' })),
    ops: (d.irreversibleOps ?? []).map((o) => ({ id: o.id, kind: o.kind, description: o.description, issueKey: o.issueKey ?? '' })),
    keep: { ...(d.commitRange ? { commitRange: d.commitRange } : {}), ...(d.recordedBy ? { recordedBy: d.recordedBy } : {}) },
  };
}

export function draftId(d: Draft): string {
  return d.originalId ?? `${d.service.trim()}#${d.seq.trim()}`;
}

/** The Deployment the form describes (source included so the engine can validate it locally). */
export function toDeployment(d: Draft, source: Source): Deployment {
  const seq = Number(d.seq);
  const dep: Deployment = {
    id: draftId(d),
    service: d.service.trim(),
    seq: d.seq.trim() === '' || !Number.isFinite(seq) ? Number.NaN : seq,
    environment: d.environment.trim(),
    deployedAt: d.deployedAt ? `${d.deployedAt.length === 16 ? `${d.deployedAt}:00` : d.deployedAt}+00:00` : '',
    issueKeys: splitList(d.issueKeys),
    migrations: d.migrationsMode === 'missing' ? null : d.migrationsMode === 'none' ? [] : d.migrations.map((m) => ({ path: m.path.trim(), sql: m.sql })),
    flags: d.flags.map((f) => ({ key: f.key.trim(), state: f.state, guards: splitList(f.guards) })),
    dependsOn: d.dependsOn.map((x) => ({ deploymentId: x.deploymentId, ...(x.reason.trim() ? { reason: x.reason.trim() } : {}) })),
    source: source === 'sample' ? 'sandbox' : 'manual',
    ...(d.keep ?? {}),
  };
  if (d.formatsMode === 'missing') dep.formats = null;
  else if (d.formatsMode === 'none') dep.formats = { reads: [], writes: [] };
  else if (d.formatsMode === 'declared') dep.formats = { reads: splitList(d.reads), writes: splitList(d.writes) };
  if (d.configMode === 'missing') dep.config = null;
  else if (d.configMode === 'none') dep.config = [];
  else if (d.configMode === 'list')
    dep.config = d.config.map((c) => ({
      key: c.key.trim(),
      change: c.change,
      ...(c.change === 'renamed' ? { to: c.to.trim() } : {}),
      ...(c.change === 'changed' && c.incompatible ? { incompatible: true } : {}),
    }));
  if (d.ops.length)
    dep.irreversibleOps = d.ops.map((o) => ({ id: o.id.trim(), kind: o.kind, description: o.description.trim(), ...(o.issueKey.trim() ? { issueKey: o.issueKey.trim() } : {}) }));
  return dep;
}

/** What CI would POST to the web trigger for this deploy (no `source`; the server sets it). */
export function ciBody(dep: Deployment): Record<string, unknown> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { source: _s, recordedBy: _r, ...rest } = dep;
  return rest;
}

/** Engine validation + ledger-level checks (duplicate id / sequence) for the form. */
export function validateDraft(engine: EngineApi | null, d: Draft, ledger: Deployment[], source: Source): ValidationIssue[] {
  const dep = toDeployment(d, source);
  const issues: ValidationIssue[] = [];
  if (!d.service.trim()) issues.push({ path: 'service', message: 'Service is required.' });
  if (d.seq.trim() === '') issues.push({ path: 'seq', message: 'Sequence number is required.' });
  if (d.migrationsMode === 'sql' && d.migrations.length === 0) issues.push({ path: 'migrations', message: 'Add at least one file, or choose “No migrations”.' });
  if (engine) {
    const r = engine.validateDeployment(dep);
    if (!r.ok) for (const i of r.issues) if (!issues.some((x) => x.path === i.path)) issues.push(i);
  }
  if (!d.originalId) {
    if (ledger.some((x) => x.id === dep.id)) issues.push({ path: 'seq', message: `${dep.id} is already recorded. The next free number for ${dep.service} is ${nextSeq(ledger, dep.service)}.` });
    else if (ledger.some((x) => x.service === dep.service && x.seq === dep.seq)) issues.push({ path: 'seq', message: `${dep.service} already has a deploy with number ${dep.seq}.` });
  }
  for (const [i, x] of d.dependsOn.entries()) {
    if (x.deploymentId && !ledger.some((l) => l.id === x.deploymentId)) issues.push({ path: `dependsOn[${i}].deploymentId`, message: `${x.deploymentId} is not in the deploy list.` });
  }
  return issues;
}

export interface PreviewChange {
  deploymentId: string;
  before?: Verdict;
  after?: Verdict;
}

export interface Preview {
  undo: { verdict: Verdict; reasons: string[]; digest: string } | null;
  undoBefore: { verdict: Verdict; reasons: string[] } | null;
  horizonsBefore: Record<string, UndoHorizon>;
  horizonsAfter: Record<string, UndoHorizon>;
  changes: PreviewChange[];
}

export function computeHorizons(engine: EngineApi, ledger: Deployment[]): Record<string, UndoHorizon> {
  const out: Record<string, UndoHorizon> = {};
  for (const svc of [...new Set(ledger.map((d) => d.service))].sort()) out[svc] = engine.undoHorizon(ledger, svc);
  return out;
}

function verdictMap(h: Record<string, UndoHorizon>): Map<string, Verdict> {
  const m = new Map<string, Verdict>();
  for (const x of Object.values(h)) for (const p of x.perDeploy) m.set(p.deploymentId, p.verdict);
  return m;
}

/** Recomputes every lane with the draft applied, and reports which undo verdicts would change. */
export function computePreview(engine: EngineApi, ledger: Deployment[], dep: Deployment, before?: Record<string, UndoHorizon>): Preview {
  const after = [...ledger.filter((x) => x.id !== dep.id), dep];
  const horizonsBefore = before ?? computeHorizons(engine, ledger);
  const horizonsAfter = computeHorizons(engine, after);
  const vb = verdictMap(horizonsBefore);
  const va = verdictMap(horizonsAfter);
  const changes: PreviewChange[] = [];
  for (const id of new Set([...vb.keys(), ...va.keys()])) {
    if (id === dep.id) continue;
    if (vb.get(id) !== va.get(id)) changes.push({ deploymentId: id, before: vb.get(id), after: va.get(id) });
  }
  changes.sort((a, b) => a.deploymentId.localeCompare(b.deploymentId));
  const a1 = engine.assess(after, { service: dep.service, undoDeploymentId: dep.id });
  const existed = ledger.some((x) => x.id === dep.id);
  const a0 = existed ? engine.assess(ledger, { service: dep.service, undoDeploymentId: dep.id }) : null;
  const titles = (rs: { title: string; severity: string }[]) => rs.filter((r) => r.severity !== 'info').map((r) => r.title);
  return {
    undo: { verdict: a1.verdict, reasons: titles(a1.reasons), digest: a1.digest },
    undoBefore: a0 ? { verdict: a0.verdict, reasons: titles(a0.reasons) } : null,
    horizonsBefore,
    horizonsAfter,
    changes,
  };
}
