// A small deterministic stand-in for app/src/engine, used to test the Forge layer in isolation (module-boundary mock).
// (null migrations -> unknown; SQL containing DROP -> block; dependents -> block; irreversible ops -> block).
// The real engine is exercised by app/test/engine/** and by engine-contract.int.test.ts.
import { createHash } from 'node:crypto';
import type { Assessment, AssessRequest, Deployment, Reason, UndoHorizon, ValidationIssue, ValidationResult, Verdict } from '../../src/engine/types';
import { ENGINE_VERSION, LIMITS } from '../../src/engine/types';

export const sha256Hex = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(',')}}`;
}

const ID = /^[A-Za-z0-9._#:-]{1,64}$/;
const SVC = /^[a-z0-9][a-z0-9-]{0,39}$/;
const KEY = /^[A-Z][A-Z0-9_]{0,254}-[1-9][0-9]{0,9}$/;

export function validateDeployment(input: unknown): ValidationResult<Deployment> {
  const issues: ValidationIssue[] = [];
  const d = input as any;
  if (!d || typeof d !== 'object' || Array.isArray(d)) return { ok: false, issues: [{ path: '', message: 'must be an object' }] };
  if (typeof d.id !== 'string' || !ID.test(d.id)) issues.push({ path: 'id', message: 'id must match [A-Za-z0-9._#:-]{1,64}' });
  if (typeof d.service !== 'string' || !SVC.test(d.service)) issues.push({ path: 'service', message: 'invalid service' });
  if (!Number.isInteger(d.seq) || d.seq < 0) issues.push({ path: 'seq', message: 'seq must be a non-negative integer' });
  if (typeof d.environment !== 'string' || !d.environment) issues.push({ path: 'environment', message: 'required' });
  if (typeof d.deployedAt !== 'string' || Number.isNaN(Date.parse(d.deployedAt))) issues.push({ path: 'deployedAt', message: 'must be ISO 8601' });
  if (!Array.isArray(d.issueKeys) || d.issueKeys.length > LIMITS.issueKeysPerDeploy || d.issueKeys.some((k: unknown) => typeof k !== 'string' || !KEY.test(k))) {
    issues.push({ path: 'issueKeys', message: 'must be Jira issue keys' });
  }
  if (d.migrations !== null && !Array.isArray(d.migrations)) issues.push({ path: 'migrations', message: 'must be an array or null' });
  if (d.formats !== undefined && d.formats !== null && typeof d.formats !== 'object') issues.push({ path: 'formats', message: 'invalid' });
  if (d.config !== undefined && d.config !== null && !Array.isArray(d.config)) issues.push({ path: 'config', message: 'invalid' });
  if (!Array.isArray(d.flags)) issues.push({ path: 'flags', message: 'must be an array' });
  if (!Array.isArray(d.dependsOn)) issues.push({ path: 'dependsOn', message: 'must be an array' });
  if (!['sandbox', 'ci', 'manual'].includes(d.source)) issues.push({ path: 'source', message: 'invalid source' });
  return issues.length ? { ok: false, issues } : { ok: true, value: JSON.parse(JSON.stringify(d)) };
}

export function validateLedger(input: unknown): ValidationResult<Deployment[]> {
  if (!Array.isArray(input)) return { ok: false, issues: [{ path: '', message: 'must be an array' }] };
  if (input.length > LIMITS.deploymentsPerLedger) return { ok: false, issues: [{ path: '', message: 'too many deployments' }] };
  const issues: ValidationIssue[] = [];
  const ids = new Set<string>();
  const seqs = new Set<string>();
  input.forEach((x, i) => {
    const r = validateDeployment(x);
    if (!r.ok) issues.push(...r.issues.map((s) => ({ path: `[${i}].${s.path}`, message: s.message })));
    else {
      if (ids.has(r.value.id)) issues.push({ path: `[${i}].id`, message: 'duplicate id' });
      if (seqs.has(`${r.value.service}#${r.value.seq}`)) issues.push({ path: `[${i}].seq`, message: 'duplicate service seq' });
      ids.add(r.value.id);
      seqs.add(`${r.value.service}#${r.value.seq}`);
    }
  });
  return issues.length ? { ok: false, issues } : { ok: true, value: JSON.parse(JSON.stringify(input)) };
}

const strip = (d: Deployment) => {
  const { source: _s, recordedBy: _r, ...rest } = d;
  return rest;
};

export function assess(ledger: Deployment[], req: AssessRequest): Assessment {
  const undo = ledger.find((d) => d.id === req.undoDeploymentId);
  if (!undo || undo.service !== req.service) throw new Error('bad request');
  const same = ledger.filter((d) => d.service === req.service).sort((a, b) => a.seq - b.seq);
  const target = [...same].reverse().find((d) => d.seq < undo.seq) ?? null;
  const reverted = same.filter((d) => d.seq >= undo.seq);
  const revertedIds = new Set(reverted.map((d) => d.id));
  const reasons: Reason[] = [];
  if (!target) reasons.push({ rule: 'R0-input', severity: 'unknown', deploymentId: undo.id, title: 'no earlier deploy to return to', detail: '', evidence: [] });
  for (const d of reverted) {
    const issueKey = d.issueKeys[0];
    if (d.migrations === null) reasons.push({ rule: 'R0-input', severity: 'unknown', deploymentId: d.id, issueKey, title: `Evidence missing for ${d.id}: migrations`, detail: '', evidence: [{ kind: 'missing', ref: d.id }] });
    for (const m of d.migrations ?? []) {
      if (/drop/i.test(m.sql)) reasons.push({ rule: 'R1-schema', severity: 'block', deploymentId: d.id, issueKey, title: `${m.path} drops data`, detail: '', evidence: [{ kind: 'migration', ref: m.path, line: 1 }] });
    }
    for (const op of d.irreversibleOps ?? []) {
      reasons.push({ rule: 'R6-irreversible', severity: 'block', deploymentId: d.id, issueKey: op.issueKey ?? issueKey, title: `${op.description} cannot be undone by redeploying`, detail: '', evidence: [] });
    }
  }
  for (const o of ledger) {
    if (o.service === req.service) continue;
    for (const dep of o.dependsOn) {
      if (revertedIds.has(dep.deploymentId)) {
        reasons.push({ rule: 'R3-dependent', severity: 'block', deploymentId: o.id, issueKey: o.issueKeys[0], title: `${o.id} relies on ${dep.deploymentId}`, detail: '', evidence: [{ kind: 'deploy', ref: o.id }] });
      }
    }
  }
  const verdict: Verdict = reasons.some((r) => r.severity === 'block') ? 'UNSAFE' : reasons.some((r) => r.severity === 'unknown') ? 'UNKNOWN' : 'SAFE';
  const paths: Assessment['paths'] = [];
  if (verdict === 'SAFE' && target) paths.push({ kind: 'rollback', verdict: 'SAFE', targetDeploymentId: target.id, steps: [{ action: 'redeploy', deploymentId: target.id, text: `Redeploy ${target.id}` }], why: 'nothing blocks it' });
  paths.push({ kind: 'fix-forward', verdict: 'SAFE', steps: [{ action: 'fix-forward', text: 'Ship a fix on top' }], why: 'always possible' });
  const request = { service: req.service, undoDeploymentId: req.undoDeploymentId };
  const relevant = [...ledger].sort((a, b) => (a.id < b.id ? -1 : 1)).map(strip);
  const digest = sha256Hex(canonicalJson({ engineVersion: ENGINE_VERSION, request, deployments: relevant, verdict, reasons }));
  return {
    engineVersion: ENGINE_VERSION,
    request,
    targetDeploymentId: target?.id ?? null,
    revertedDeploymentIds: reverted.map((d) => d.id),
    verdict,
    reasons,
    paths,
    assumptions: ['Ledger order reflects real rollout order.'],
    limitations: ['Verdict covers the declared ledger only.'],
    digest,
  };
}

export function undoHorizon(ledger: Deployment[], service: string): UndoHorizon {
  const same = ledger.filter((d) => d.service === service).sort((a, b) => b.seq - a.seq);
  if (!same.length) throw new Error('no such service');
  const perDeploy = same.map((d) => ({ deploymentId: d.id, verdict: assess(ledger, { service, undoDeploymentId: d.id }).verdict }));
  let safeBackTo: string | null = null;
  let closedBy: UndoHorizon['closedBy'] = null;
  for (let i = 0; i < same.length; i++) {
    const a = assess(ledger, { service, undoDeploymentId: same[i]!.id });
    if (a.verdict === 'SAFE') safeBackTo = a.targetDeploymentId;
    else {
      closedBy = { deploymentId: same[i]!.id, verdict: a.verdict, topReason: a.reasons[0]?.title ?? '' };
      break;
    }
  }
  return { service, currentDeploymentId: same[0]!.id, safeBackTo, closedBy, perDeploy, digest: sha256Hex(canonicalJson({ service, perDeploy })) };
}

const at = (h: number) => new Date(Date.UTC(2026, 11, 18, h)).toISOString();
const dep = (service: string, seq: number, h: number, extra: Partial<Deployment> = {}): Deployment => ({
  id: `${service}#${seq}`,
  service,
  seq,
  environment: 'production',
  deployedAt: at(h),
  issueKeys: [],
  migrations: [],
  flags: [],
  dependsOn: [],
  source: 'sandbox',
  ...extra,
});

export function sampleLedger(): Deployment[] {
  return [
    dep('checkout', 1428, 1, { issueKeys: ['SAMPLE-1'], formats: { reads: ['order.v1'], writes: ['order.v1'] } }),
    dep('checkout', 1429, 2, { issueKeys: ['SAMPLE-1'], migrations: [{ path: 'db/0040_idx.sql', sql: 'CREATE INDEX i ON orders(x);' }] }),
    dep('checkout', 1430, 3, { issueKeys: ['SAMPLE-1'], migrations: null }),
    dep('checkout', 1431, 4, { issueKeys: ['SAMPLE-2'], config: [{ key: 'LEGACY_REF_MODE', change: 'removed' }] }),
    dep('checkout', 1432, 5, {
      issueKeys: ['SAMPLE-2'],
      migrations: [{ path: 'db/0042_drop_legacy_ref.sql', sql: 'ALTER TABLE orders DROP COLUMN legacy_ref;' }],
      flags: [{ key: 'new-checkout', state: 'on', guards: ['SAMPLE-2'] }],
    }),
    dep('checkout', 1433, 7, { issueKeys: ['SAMPLE-3'] }),
    dep('billing', 86, 1, { issueKeys: ['SAMPLE-7'] }),
    dep('billing', 87, 2, { issueKeys: ['SAMPLE-7'], irreversibleOps: [{ id: 'backfill-invoices', kind: 'data-backfill', description: 'Backfilled invoice.v2 totals', issueKey: 'SAMPLE-7' }] }),
    dep('billing', 88, 6, { issueKeys: ['SAMPLE-7'], dependsOn: [{ deploymentId: 'checkout#1432', reason: 'reads legacy_ref_v2' }] }),
  ];
}

export const SAMPLE_ISSUES = [
  { key: 'SAMPLE-1', summary: 'Checkout: charge sales tax by region' },
  { key: 'SAMPLE-2', summary: 'Checkout: retire orders.legacy_ref and save orders as order.v2' },
  { key: 'SAMPLE-3', summary: 'Checkout: CSS tweak on the order summary' },
  { key: 'SAMPLE-7', summary: 'Billing: invoice v2 totals' },
];

export function bindSampleIssueKeys(ledger: Deployment[], binding: Record<string, string>): Deployment[] {
  const m = (k: string) => (Object.prototype.hasOwnProperty.call(binding, k) ? binding[k]! : k);
  return ledger.map((d) => {
    const out: Deployment = { ...d, issueKeys: d.issueKeys.map(m), flags: d.flags.map((f) => ({ ...f, guards: f.guards.map(m) })) };
    if (d.irreversibleOps) out.irreversibleOps = d.irreversibleOps.map((op) => (op.issueKey ? { ...op, issueKey: m(op.issueKey) } : { ...op }));
    return out;
  });
}

export function engineModule() {
  return {
    ENGINE_VERSION, LIMITS, validateDeployment, validateLedger, assess, undoHorizon, sampleLedger, canonicalJson, sha256Hex,
    SAMPLE_ISSUES, bindSampleIssueKeys,
  };
}
