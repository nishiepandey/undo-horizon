// Rollback assessment (rules R0-R6), verdict lattice, undo paths and digest.
// Pure and deterministic: no I/O, clock or randomness; the result does not depend on ledger order.

import {
  ENGINE_VERSION,
  type AssessRequest,
  type Assessment,
  type Deployment,
  type Evidence,
  type Reason,
  type ReasonSeverity,
  type RuleId,
  type UndoPath,
  type ValidationIssue,
  type ValidationResult,
  type Verdict,
} from './types';
import { analyzeMigrationFile, newWindowContext, type StatementFinding } from './sql';
import { canonicalJson } from './canonical';
import { sha256Hex } from './sha256';
import { parseIsoMillis } from './validate';

export const LIMITATIONS: readonly string[] = [
  'Cannot see data-only side effects outside migrations (queues, caches, external APIs, emails sent).',
  'Classifies SQL by statement shape; stored procedures and dynamic SQL are UNKNOWN.',
  'Verdict covers the declared ledger only.',
];

export const FIXED_ASSUMPTIONS: readonly string[] = [
  'Ledger order reflects real rollout order.',
  'Migrations are not reverted by redeploying old code.',
];

export const NO_FORMATS_ASSUMPTION = 'No durable-format declarations (saved data formats); format compatibility not checked.';

/** Severity order used everywhere: higher is worse. A missing input can never produce SAFE. */
export const VERDICT_RANK: Record<Verdict, number> = { SAFE: 0, PARTIAL: 1, UNKNOWN: 2, UNSAFE: 3 };

const SEVERITY_RANK: Record<ReasonSeverity, number> = { block: 0, unknown: 1, info: 2 };
const RULE_RANK: Record<RuleId, number> = {
  'R0-input': 0,
  'R1-schema': 1,
  'R2-format': 2,
  'R3-dependent': 3,
  'R4-flag': 4,
  'R5-config': 5,
  'R6-irreversible': 6,
};

/** Thrown by assess()/undoHorizon() when the request does not refer to the ledger (a validation error). */
export class AssessRequestError extends Error {
  readonly issues: ValidationIssue[];
  constructor(issues: ValidationIssue[]) {
    super(issues.map((i) => `${i.path}: ${i.message}`).join(' '));
    this.name = 'AssessRequestError';
    this.issues = issues;
  }
}

/** Ledger-level checks the engine relies on (ids and (service, seq) unique). */
function ledgerIssues(ledger: unknown): ValidationIssue[] {
  if (!Array.isArray(ledger)) return [{ path: 'ledger', message: 'The ledger must be a list of deployments.' }];
  const issues: ValidationIssue[] = [];
  const ids = new Set<string>();
  const seqs = new Set<string>();
  ledger.forEach((d: Deployment, i) => {
    if (typeof d !== 'object' || d === null || typeof d.id !== 'string' || typeof d.service !== 'string') {
      issues.push({ path: `ledger[${i}]`, message: 'Not a deployment.' });
      return;
    }
    if (ids.has(d.id)) issues.push({ path: `ledger[${i}].id`, message: `Duplicate deployment id "${d.id}".` });
    const sk = `${d.service}\u0000${d.seq}`;
    if (seqs.has(sk)) issues.push({ path: `ledger[${i}].seq`, message: `${d.service} has two deploys with seq ${d.seq}.` });
    ids.add(d.id);
    seqs.add(sk);
  });
  return issues;
}

/** Checks that `req` names a deploy of `req.service` in `ledger`. assess() throws AssessRequestError on failure. */
export function checkAssessRequest(ledger: Deployment[], req: AssessRequest): ValidationResult<AssessRequest> {
  const issues = ledgerIssues(ledger);
  if (typeof req !== 'object' || req === null || typeof req.service !== 'string' || typeof req.undoDeploymentId !== 'string') {
    issues.push({ path: 'request', message: 'The request needs a service and an undoDeploymentId.' });
    return { ok: false, issues };
  }
  if (issues.length === 0) {
    const undo = ledger.find((d) => d.id === req.undoDeploymentId);
    if (!undo) {
      issues.push({ path: 'request.undoDeploymentId', message: `No deployment with id "${req.undoDeploymentId}" in this ledger.` });
    } else if (undo.service !== req.service) {
      issues.push({
        path: 'request.service',
        message: `${undo.id} belongs to service "${undo.service}", not "${req.service}".`,
      });
    }
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: { service: req.service, undoDeploymentId: req.undoDeploymentId } };
}

// ---------------------------------------------------------------------------------------------
// Plain-English helpers

const first = (d: Deployment): string | undefined => d.issueKeys[0];
const baseName = (path: string): string => path.split('/').pop() || path;
const list = (xs: string[]): string => (xs.length === 0 ? 'nothing' : xs.join(', '));

/** "order.v2" -> "version 2 of saved order records"; anything else -> "a saved data format". */
export function explainFormat(fmt: string): string {
  const m = /^(.+?)[._:@/-]?v(\d+)$/i.exec(fmt);
  if (m && m[1]) {
    const base = m[1].replace(/[._:@/+-]+/g, ' ').trim();
    if (base) return `version ${Number(m[2])} of saved ${base} records`;
  }
  return 'a saved data format';
}

function migrationTail(f: StatementFinding, target: string): string {
  switch (f.tail) {
    case 'expects':
      return `${target} still expects ${f.object ?? 'it'} as it was`;
    case 'data':
      return `${target} still uses it, and redeploying cannot bring the data back`;
    case 'rows':
      return `redeploying ${target} cannot bring the rows back`;
    case 'writes':
      return `${target} may write rows the database now rejects`;
    case 'not-recreated':
      return `redeploying ${target} does not recreate it`;
    case 'tolerate':
      return `confirm ${target} can read the changed rows`;
    case 'check':
    case 'none':
    default:
      return `check by hand that ${target} still works with it`;
  }
}

const OP_KIND_TEXT: Record<string, string> = {
  'data-backfill': 'A one-off job rewrote stored data',
  'data-delete': 'Data was deleted',
  'external-contract': 'An outside system was switched to a new contract',
  'notification-sent': 'Messages already went out to people',
  other: 'A one-way operation ran',
};

// ---------------------------------------------------------------------------------------------
// Core (reasons + verdict, no paths)

interface Core {
  undo: Deployment;
  target: Deployment | null;
  /** Same-service deploys, ascending seq. */
  same: Deployment[];
  reverted: Deployment[];
  /** Other-service deploys that depend on a reverted deploy (sorted by id). */
  dependents: Deployment[];
  reasons: Reason[];
  assumptions: string[];
  verdict: Verdict;
}

/** Verdict lattice: an unmitigated block -> UNSAFE; else any unknown -> UNKNOWN; else any (flag-mitigable) block -> PARTIAL. */
export function verdictOf(reasons: Reason[]): Verdict {
  const blocks = reasons.filter((r) => r.severity === 'block');
  if (blocks.some((r) => r.mitigableByFlag === undefined)) return 'UNSAFE';
  if (reasons.some((r) => r.severity === 'unknown')) return 'UNKNOWN';
  if (blocks.length > 0) return 'PARTIAL';
  return 'SAFE';
}

function bySeq(a: Deployment, b: Deployment): number {
  return a.seq - b.seq;
}

function core(ledger: Deployment[], req: AssessRequest): Core {
  const undo = ledger.find((d) => d.id === req.undoDeploymentId)!;
  const same = ledger.filter((d) => d.service === req.service).sort(bySeq);
  const earlier = same.filter((d) => d.seq < undo.seq);
  const target = earlier.length > 0 ? earlier[earlier.length - 1]! : null;
  const reverted = same.filter((d) => d.seq >= undo.seq);
  const revertedIds = new Set(reverted.map((d) => d.id));
  const dependents = ledger
    .filter((o) => o.service !== req.service && o.dependsOn.some((dep) => revertedIds.has(dep.deploymentId)))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const reasons: Reason[] = [];
  const assumptions: string[] = [];
  const assume = (s: string): void => {
    if (!assumptions.includes(s)) assumptions.push(s);
  };
  const add = (
    rule: RuleId,
    severity: ReasonSeverity,
    d: Deployment,
    title: string,
    detail: string,
    evidence: Evidence[],
    issueKey: string | undefined = first(d),
  ): Reason => {
    const r: Reason = { rule, severity, deploymentId: d.id, title, detail, evidence };
    if (issueKey !== undefined) r.issueKey = issueKey;
    reasons.push(r);
    return r;
  };

  if (!target) {
    add(
      'R0-input',
      'unknown',
      undo,
      `No earlier ${req.service} deploy to return to, so ${undo.id} cannot be rolled back`,
      `${undo.id} is the oldest ${req.service} deploy in the ledger. Record the deploy before it to assess this rollback.`,
      [{ kind: 'missing', ref: undo.id }],
    );
    for (const a of FIXED_ASSUMPTIONS) assume(a);
    return finish({ undo, target, same, reverted, dependents, reasons, assumptions, verdict: 'UNKNOWN' }, ledger);
  }
  const T = target.id;

  // R0: missing evidence on reverted deploys; target's own gaps are info.
  for (const d of reverted) {
    if (d.migrations === null) {
      add(
        'R0-input',
        'unknown',
        d,
        `No migration list for ${d.id} (CI could not read it), so its database changes are unknown`,
        `migrations is "not known" for ${d.id}. Record the migration files that ran (or "none") to get a verdict.`,
        [{ kind: 'missing', ref: d.id, excerpt: 'migrations' }],
      );
    }
    if (d.formats === null) {
      add(
        'R0-input',
        'unknown',
        d,
        `No saved-data format info for ${d.id}, so whether ${T} can read its data is unknown`,
        `formats is "not known" for ${d.id}. Declare what it reads and writes (or leave formats out if the service has none).`,
        [{ kind: 'missing', ref: d.id, excerpt: 'formats' }],
      );
    }
    if (d.config === null) {
      add(
        'R0-input',
        'unknown',
        d,
        `No config change list for ${d.id}, so whether ${T} still finds its settings is unknown`,
        `config is "not known" for ${d.id}. Record the config keys it added, removed, renamed or changed (or "none").`,
        [{ kind: 'missing', ref: d.id, excerpt: 'config' }],
      );
    }
  }
  if (target.migrations === null) {
    add(
      'R0-input',
      'info',
      target,
      `The target ${T} has no migration list, so its own database changes are unverified`,
      `This does not block rolling back to ${T}, but nobody has checked what ${T}'s own migrations did.`,
      [{ kind: 'missing', ref: T, excerpt: 'migrations' }],
    );
  }
  const chain = [target, ...reverted];
  for (let k = 1; k < chain.length; k++) {
    const a = chain[k - 1]!;
    const b = chain[k]!;
    const ta = parseIsoMillis(a.deployedAt);
    const tb = parseIsoMillis(b.deployedAt);
    if (ta === null || tb === null) {
      const bad = ta === null ? a : b;
      add(
        'R0-input',
        'unknown',
        bad,
        `The deploy time of ${bad.id} is not a valid time, so the rollout order is unclear`,
        `deployedAt "${bad.deployedAt}" must be ISO 8601 with an offset.`,
        [{ kind: 'deploy', ref: bad.id }],
      );
    } else if (tb < ta) {
      add(
        'R0-input',
        'unknown',
        b,
        `${b.id} is numbered after ${a.id} but recorded as deployed earlier, so the rollout order is unclear`,
        `deployedAt ${b.deployedAt} is before ${a.deployedAt}. Fix the ledger so seq order matches the real rollout order.`,
        [{ kind: 'deploy', ref: b.id }],
      );
    }
  }

  // R1: every migration statement in the reverted deploys, with window context.
  const ctx = newWindowContext();
  for (const d of reverted) {
    if (!d.migrations) continue;
    for (const file of d.migrations) {
      for (const f of analyzeMigrationFile(file, ctx)) {
        if (f.annotationLine !== undefined) assume(`${file.path}:${f.annotationLine} declared expand-only by author`);
        if (f.migrationClass === 'expand') continue;
        const severity: ReasonSeverity = f.migrationClass === 'contract' || f.migrationClass === 'destroy' ? 'block' : 'unknown';
        const loc = f.fileLevel && f.line === 1 ? baseName(file.path) : `${baseName(file.path)} line ${f.line}`;
        add(
          'R1-schema',
          severity,
          d,
          `${loc} ${f.action}; ${migrationTail(f, T)}`,
          `${f.reason} ${file.path} line ${f.line}: ${f.excerpt || '(empty)'}`,
          [{ kind: 'migration', ref: file.path, line: f.line, excerpt: f.excerpt, migrationClass: f.migrationClass }],
        );
      }
    }
  }

  // R2: durable formats (seed reference/model.py).
  const declaring = same.filter((d) => d.formats);
  if (declaring.length === 0 && !same.some((d) => d.formats === null)) {
    assume(NO_FORMATS_ASSUMPTION);
  } else {
    for (const d of reverted) {
      if (d.formats !== undefined) continue;
      if (declaring.length > 0) {
        // Other deploys of this service declare formats, so silence here is a gap, not "none".
        add(
          'R0-input',
          'unknown',
          d,
          `${d.id} did not declare its saved-data formats; other ${req.service} deploys do, so format safety is unknown`,
          `Declare what ${d.id} reads and writes (an empty list is fine) or mark it "not known".`,
          [{ kind: 'missing', ref: d.id, excerpt: 'formats' }],
        );
      } else {
        assume(`Saved-data formats not declared for ${d.id}; its format compatibility not checked.`);
      }
    }
    // retained: every format written by any deploy of the service up to the last reverted one, with producers.
    const retained = new Map<string, Deployment[]>();
    for (const d of same) {
      if (!d.formats) continue;
      for (const w of d.formats.writes) {
        const p = retained.get(w);
        if (p) p.push(d);
        else retained.set(w, [d]);
      }
    }
    const fmts = [...retained.keys()].sort();
    const revertedWrites = reverted.some((d) => d.formats && d.formats.writes.length > 0);
    if (target.formats === null) {
      if (fmts.length > 0) {
        add(
          'R2-format',
          'unknown',
          target,
          `No saved-data format info for the target ${T}, so whether it can read today's data is unknown`,
          `formats is "not known" for ${T}. Declare which formats it reads.`,
          [{ kind: 'missing', ref: T, excerpt: 'formats' }],
        );
      }
    } else if (target.formats === undefined) {
      if (revertedWrites) {
        add(
          'R2-format',
          'unknown',
          target,
          `${T} never declared which saved-data formats it can read, so format safety is unknown`,
          `Deploys after ${T} declare formats they write, but ${T} declares nothing it reads (target reader formats not declared).`,
          [{ kind: 'missing', ref: T, excerpt: 'formats' }],
        );
      } else if (fmts.length > 0) {
        assume(`${T} did not declare the formats it reads; format compatibility not checked.`);
      }
    } else {
      const readable = new Set(target.formats.reads);
      for (const fmt of fmts) {
        if (readable.has(fmt)) continue;
        const producers = retained.get(fmt)!;
        const witness = producers.find((p) => p.seq >= undo.seq) ?? producers[0]!;
        const reverting = witness.seq >= undo.seq;
        add(
          'R2-format',
          'block',
          witness,
          reverting
            ? `${T} cannot read ${fmt} (${explainFormat(fmt)}), which ${witness.id} started saving`
            : `${T} cannot read ${fmt} (${explainFormat(fmt)}), which ${witness.id} already saved before it`,
          `Data saved as ${fmt} stays in the database after a rollback, and ${T} reads only ${list(target.formats.reads)}.` +
            ` First written by ${witness.id}.`,
          [
            { kind: 'format', ref: fmt },
            { kind: 'deploy', ref: witness.id },
          ],
        );
      }
    }
    // Forward check: what the build running now already cannot read.
    const last = reverted[reverted.length - 1]!;
    if (last.formats) {
      const readsNow = new Set(last.formats.reads);
      const broken = fmts.filter((f) => !readsNow.has(f));
      if (broken.length > 0) {
        add(
          'R2-format',
          'info',
          last,
          `${last.id} (running now) already cannot read ${broken.join(', ')}; rolling back does not cause that`,
          `Forward already broken: these saved formats exist but the current build does not read them (${broken
            .map((f) => `${f}: ${explainFormat(f)}`)
            .join('; ')}).`,
          broken.map((f) => ({ kind: 'format', ref: f })),
        );
      }
    }
  }

  // R3: other services that rely on a reverted deploy.
  for (const o of dependents) {
    for (const dep of o.dependsOn) {
      if (!revertedIds.has(dep.deploymentId)) continue;
      add(
        'R3-dependent',
        'block',
        o,
        `${o.id} relies on ${dep.deploymentId}${dep.reason ? ` (${dep.reason})` : ''}; roll ${o.id} back first or keep ${dep.deploymentId}`,
        `${o.id} was deployed relying on ${dep.deploymentId}. Rolling ${req.service} back to ${T} removes it while ${o.id} still runs.`,
        [
          { kind: 'deploy', ref: o.id },
          { kind: 'deploy', ref: dep.deploymentId },
        ],
      );
    }
  }

  // R5: config keys.
  const configDeclared = same.some((d) => Array.isArray(d.config));
  for (const d of reverted) {
    if (d.config === undefined) {
      if (configDeclared) {
        // Other deploys of this service declare config changes, so silence here is a gap, not "none".
        add(
          'R0-input',
          'unknown',
          d,
          `${d.id} did not declare its config changes; other ${req.service} deploys do, so config safety is unknown`,
          `Record the config keys ${d.id} added, removed, renamed or changed ("none" is fine) or mark it "not known".`,
          [{ kind: 'missing', ref: d.id, excerpt: 'config' }],
        );
      } else {
        assume(`Config changes not declared for ${d.id}.`);
      }
      continue;
    }
    if (d.config === null) continue; // R0 above
    for (const c of d.config) {
      const ev: Evidence[] = [{ kind: 'config', ref: c.key }];
      if (c.change === 'removed') {
        add(
          'R5-config',
          'block',
          d,
          `${d.id} removed the config setting ${c.key}, which ${T} still reads`,
          `${T} was built when ${c.key} existed. Restore ${c.key} before rolling back, or keep ${d.id}.`,
          ev,
        );
      } else if (c.change === 'renamed') {
        add(
          'R5-config',
          'block',
          d,
          `${d.id} renamed the config setting ${c.key} to ${c.to ?? '?'}; ${T} still reads ${c.key}`,
          `${T} looks for ${c.key}. Restore the old name before rolling back, or keep ${d.id}.`,
          ev,
        );
      } else if (c.change === 'changed' && c.incompatible === true) {
        add(
          'R5-config',
          'block',
          d,
          `${d.id} changed the config setting ${c.key} to a value ${T} does not understand`,
          `The new value of ${c.key} is marked incompatible with older code. Restore the old value before rolling back.`,
          ev,
        );
      }
    }
  }

  // R6: declared one-way operations.
  const neverFlag = new Set<Reason>();
  for (const d of reverted) {
    for (const op of d.irreversibleOps ?? []) {
      const desc = op.description.replace(/[.\s]+$/, '');
      const r = add(
        'R6-irreversible',
        'block',
        d,
        `${desc} cannot be undone by redeploying`,
        `${OP_KIND_TEXT[op.kind] ?? OP_KIND_TEXT.other} with ${d.id} (${op.id}); redeploying ${T} does not reverse it.`,
        [{ kind: 'irreversible', ref: op.id }],
        op.issueKey ?? first(d),
      );
      if (op.kind === 'data-delete' || op.kind === 'external-contract') neverFlag.add(r);
    }
  }

  // R4: flags turned on in the reverted window (and not turned off later in it) gate reasons by issue key.
  const flagsOn = new Map<string, string[]>();
  for (const d of reverted) {
    for (const f of d.flags) {
      if (f.state === 'on') flagsOn.set(f.key, f.guards);
      else flagsOn.delete(f.key);
    }
  }
  const flagKeys = [...flagsOn.keys()].sort();
  for (const r of reasons) {
    if (r.severity === 'info' || r.issueKey === undefined || neverFlag.has(r)) continue;
    const k = flagKeys.find((key) => flagsOn.get(key)!.includes(r.issueKey!));
    if (k !== undefined) r.mitigableByFlag = k;
  }

  for (const a of FIXED_ASSUMPTIONS) assume(a);
  return finish({ undo, target, same, reverted, dependents, reasons, assumptions, verdict: 'SAFE' }, ledger);
}

function finish(c: Core, ledger: Deployment[]): Core {
  const at = new Map<string, number>();
  for (const d of ledger) at.set(d.id, parseIsoMillis(d.deployedAt) ?? Number.MAX_SAFE_INTEGER);
  const cmp = (a: string | number | undefined, b: string | number | undefined): number => {
    const x = a ?? '';
    const y = b ?? '';
    return x < y ? -1 : x > y ? 1 : 0;
  };
  c.reasons.sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      (at.get(a.deploymentId) ?? 0) - (at.get(b.deploymentId) ?? 0) ||
      cmp(a.deploymentId, b.deploymentId) ||
      RULE_RANK[a.rule] - RULE_RANK[b.rule] ||
      cmp(a.evidence[0]?.ref, b.evidence[0]?.ref) ||
      (a.evidence[0]?.line ?? 0) - (b.evidence[0]?.line ?? 0) ||
      cmp(a.title, b.title) ||
      cmp(a.evidence[0]?.migrationClass, b.evidence[0]?.migrationClass),
  );
  c.verdict = c.target ? verdictOf(c.reasons) : 'UNKNOWN';
  return c;
}

// ---------------------------------------------------------------------------------------------
// Digest

const CONTENT_KEYS = [
  'id',
  'service',
  'seq',
  'environment',
  'deployedAt',
  'issueKeys',
  'commitRange',
  'migrations',
  'formats',
  'flags',
  'config',
  'irreversibleOps',
  'dependsOn',
] as const;

/** A deploy's content only: bookkeeping (source, recordedBy, storage timestamps, unknown fields) is excluded. */
export function digestContent(d: Deployment): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const rec = d as unknown as Record<string, unknown>;
  for (const k of CONTENT_KEYS) if (rec[k] !== undefined) out[k] = rec[k];
  return out;
}

function digestDeployments(ds: Deployment[]): Record<string, unknown>[] {
  const uniq = new Map<string, Deployment>();
  for (const d of ds) uniq.set(d.id, d);
  return [...uniq.keys()].sort().map((id) => digestContent(uniq.get(id)!));
}

// ---------------------------------------------------------------------------------------------
// Public API

function assertValid(ledger: Deployment[], req: AssessRequest): void {
  const chk = checkAssessRequest(ledger, req);
  if (!chk.ok) throw new AssessRequestError(chk.issues);
}

/** Verdict and reasons only (no paths). Used by undoHorizon and the partial-rollback scan. */
export function assessVerdict(ledger: Deployment[], req: AssessRequest): { verdict: Verdict; reasons: Reason[]; targetDeploymentId: string | null } {
  assertValid(ledger, req);
  const c = core(ledger, req);
  return { verdict: c.verdict, reasons: c.reasons, targetDeploymentId: c.target?.id ?? null };
}

export function assess(ledger: Deployment[], req: AssessRequest): Assessment {
  assertValid(ledger, req);
  const request: AssessRequest = { service: req.service, undoDeploymentId: req.undoDeploymentId };
  const c = core(ledger, request);
  const latest = c.same[c.same.length - 1]!;
  const problems = c.reasons.filter((r) => r.severity !== 'info');

  let rollback: UndoPath | undefined;
  if (c.verdict === 'SAFE' && c.target) {
    rollback = {
      kind: 'rollback',
      verdict: 'SAFE',
      targetDeploymentId: c.target.id,
      steps: [
        {
          action: 'redeploy',
          service: request.service,
          deploymentId: c.target.id,
          text: `Redeploy ${c.target.id} (undoes ${list(c.reverted.map((d) => d.id))})`,
        },
      ],
      why: `Nothing declared in ${list(c.reverted.map((d) => d.id))} blocks a full rollback to ${c.target.id}.`,
    };
  }

  // Partial rollback: scan later deploys from the newest backwards; take the first SAFE undo and extend it
  // as far back as the undos stay SAFE (undo as much as is safe).
  let partial: UndoPath | undefined;
  if (c.verdict !== 'SAFE') {
    const later = c.same.filter((d) => d.seq > c.undo.seq).reverse();
    let best: { d: Deployment; target: Deployment } | undefined;
    for (const l of later) {
      const sub = core(ledger, { service: request.service, undoDeploymentId: l.id });
      if (sub.verdict === 'SAFE' && sub.target) best = { d: l, target: sub.target };
      else if (best) break;
    }
    if (best) {
      const undone = c.same.filter((d) => d.seq >= best!.d.seq).map((d) => d.id);
      partial = {
        kind: 'partial-rollback',
        verdict: 'SAFE',
        targetDeploymentId: best.target.id,
        steps: [
          {
            action: 'redeploy',
            service: request.service,
            deploymentId: best.target.id,
            text: `Redeploy ${best.target.id} (undoes only ${list(undone)})`,
          },
        ],
        why:
          `Undoes only ${list(undone)} and keeps ${best.target.id} running, so ` +
          (problems.length === 1
            ? 'the problem listed for the full rollback does not apply.'
            : `the ${problems.length} problems listed for the full rollback do not apply.`) +
          ` It does not undo ${c.undo.id} itself.`,
      };
    }
  }

  let flagOff: UndoPath | undefined;
  const flags = [...new Set(c.reasons.map((r) => r.mitigableByFlag).filter((k): k is string => k !== undefined))].sort();
  if (flags.length > 0 && c.target) {
    const guarded = [
      ...new Set(c.reasons.filter((r) => r.mitigableByFlag !== undefined && r.issueKey).map((r) => r.issueKey!)),
    ];
    flagOff = {
      kind: 'flag-off',
      verdict: 'PARTIAL',
      targetDeploymentId: latest.id,
      steps: [
        ...flags.map((k) => ({ action: 'flag-off' as const, flagKey: k, text: `Turn off the flag ${k}` })),
        {
          action: 'hold' as const,
          service: request.service,
          deploymentId: latest.id,
          text: `Keep ${latest.id} running (do not roll back)`,
        },
      ],
      why:
        `Keeps ${latest.id} running, so the rollback problems do not apply; only the behaviour behind ${list(flags)}` +
        `${guarded.length ? ` (${list(guarded)})` : ''} is switched off. Anything not behind the flag stays live.`,
    };
  }

  const owners = [...new Set(c.reasons.filter((r) => r.severity === 'block' && r.issueKey).map((r) => r.issueKey!))];
  const fixForward: UndoPath = {
    kind: 'fix-forward',
    verdict: 'SAFE',
    targetDeploymentId: latest.id,
    steps: [
      {
        action: 'fix-forward',
        service: request.service,
        deploymentId: latest.id,
        text: owners.length
          ? `Ship a fix on top of ${latest.id}; owners: ${list(owners)}`
          : `Ship a fix on top of ${latest.id}`,
      },
    ],
    why: 'Leaves every shipped change in place, so no rollback problem applies; the incident lasts until the fix ships.',
  };

  const paths: UndoPath[] = [];
  if (rollback) paths.push(rollback);
  if (c.verdict === 'PARTIAL' && flagOff) {
    paths.push(flagOff);
    if (partial) paths.push(partial);
  } else {
    if (partial) paths.push(partial);
    if (flagOff) paths.push(flagOff);
  }
  paths.push(fixForward);

  const digest = sha256Hex(
    canonicalJson({
      engineVersion: ENGINE_VERSION,
      request,
      deployments: digestDeployments([...c.same, ...c.dependents]),
      verdict: c.verdict,
      reasons: c.reasons,
    }),
  );

  return {
    engineVersion: ENGINE_VERSION,
    request,
    targetDeploymentId: c.target?.id ?? null,
    revertedDeploymentIds: c.reverted.map((d) => d.id),
    verdict: c.verdict,
    reasons: c.reasons,
    paths,
    assumptions: c.assumptions,
    limitations: [...LIMITATIONS],
    digest,
  };
}

/** Internal hooks for undoHorizon (same module family). */
export const _internal = { core, ledgerIssues, digestDeployments };
