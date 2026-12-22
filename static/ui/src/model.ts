// Plain-language wording and small pure helpers. Every user-facing sentence about verdicts lives here,
// so tests pin it and copy stays consistent between the project page, the issue panel and the table view.
import type { Assessment, Deployment, Evidence, MigrationClass, Reason, ReasonSeverity, UndoHorizon, UndoPath, Verdict } from '@engine/types';

export const VERDICT_META: Record<Verdict, { glyph: string; word: string; tone: string; short: string }> = {
  SAFE: { glyph: '✓', word: 'SAFE', tone: 'safe', short: 'Safe to undo' },
  PARTIAL: { glyph: '◐', word: 'PARTIAL', tone: 'partial', short: 'Partly undoable' },
  UNKNOWN: { glyph: '?', word: 'UNKNOWN', tone: 'unknown', short: 'Can’t tell' },
  UNSAFE: { glyph: '✕', word: 'UNSAFE', tone: 'unsafe', short: 'Unsafe to undo' },
};

export const SEVERITY_META: Record<ReasonSeverity, { glyph: string; label: string }> = {
  block: { glyph: '✕', label: 'Blocks rollback' },
  unknown: { glyph: '?', label: 'Not verified' },
  info: { glyph: 'ⓘ', label: 'Note' },
};

/** "checkout#1432" → "checkout #1432"; inside the checkout lane → "#1432". */
export function deployLabel(id: string, inService?: string): string {
  const m = /^([a-z0-9][a-z0-9-]*)#(.+)$/.exec(id);
  if (!m) return id;
  return inService && m[1] === inService ? `#${m[2]}` : `${m[1]} #${m[2]}`;
}

export function serviceOf(id: string): string | null {
  return /^([a-z0-9][a-z0-9-]*)#/.exec(id)?.[1] ?? null;
}

/**
 * saying what that means. The glyph is decorative; the words carry the meaning.
 */
export function horizonSentence(h: UndoHorizon): { glyph: string; text: string; plain: string; tone: 'open' | 'closed' | 'unknown' | 'empty' } {
  const svc = h.service;
  const last = h.perDeploy[h.perDeploy.length - 1]?.deploymentId;
  if (h.perDeploy.length === 0) return { glyph: '↶', text: 'No deploys recorded yet.', plain: '', tone: 'empty' };
  if (h.perDeploy.length === 1)
    return { glyph: '↶', text: `Only ${deployLabel(h.currentDeploymentId, svc)} recorded`, plain: 'There is no earlier deploy to roll back to yet.', tone: 'empty' };
  const c = h.closedBy;
  // Fully open: every undo back to the oldest recorded deploy is SAFE.
  if (!c || c.startOfLedger || (c.deploymentId === last && h.safeBackTo === last)) {
    const to = deployLabel(h.safeBackTo ?? last ?? '', svc);
    return { glyph: '↶', text: `Safe back to ${to} · back to the first recorded deploy`, plain: `Every recorded deploy can be rolled back, as far as the first one recorded (${to}).`, tone: 'open' };
  }
  const by = deployLabel(c.deploymentId, svc);
  const why = c.topReason;
  const how = c.verdict === 'UNKNOWN' ? 'can’t be verified' : c.verdict === 'PARTIAL' ? 'is only partly possible' : 'is not safe';
  const tone = c.verdict === 'UNKNOWN' ? 'unknown' : 'closed';
  if (h.safeBackTo) {
    const sb = deployLabel(h.safeBackTo, svc);
    return { glyph: '↶', text: `Safe back to ${sb} · closed by ${by} (${why})`, plain: `Rolling back to ${sb} is safe. Undoing ${by} or anything older ${how}.`, tone };
  }
  return {
    glyph: '↶',
    text: `No safe rollback · closed by ${by} (${why})`,
    plain: `Even undoing the latest deploy (${deployLabel(h.currentDeploymentId, svc)}) ${how}.`,
    tone,
  };
}

/** The verdict card's first sentence: what you asked, and the answer, in plain words. */
export function verdictHeadline(a: Assessment): string {
  const svc = a.request.service;
  const undo = deployLabel(a.request.undoDeploymentId, svc);
  const t = a.targetDeploymentId ? deployLabel(a.targetDeploymentId, svc) : null;
  const blocks = a.reasons.filter((r) => r.severity === 'block').length;
  const unknowns = a.reasons.filter((r) => r.severity === 'unknown').length;
  switch (a.verdict) {
    case 'SAFE':
      return t ? `Rolling ${svc} back to ${t} looks safe, based on what was recorded.` : `Undoing ${undo} looks safe, based on what was recorded.`;
    case 'PARTIAL':
      return `A full rollback of ${svc} to ${t ?? 'the earlier build'} isn’t safe, but part of it can be undone.`;
    case 'UNKNOWN':
      return `Can’t tell whether rolling ${svc} back to ${t ?? 'an earlier build'} is safe: ${plural(unknowns, 'piece of evidence is', 'pieces of evidence are')} missing. This is not the same as safe.`;
    case 'UNSAFE':
      return `Don’t roll ${svc} back to ${t ?? 'the earlier build'}: ${plural(blocks, 'change', 'changes')} can’t be undone by redeploying.`;
  }
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** What the request means: "Undo #1432 = return checkout to #1431 (reverts #1432, #1433)". */
export function requestSentence(a: Assessment): string {
  const svc = a.request.service;
  const rev = a.revertedDeploymentIds.map((id) => deployLabel(id, svc)).join(', ');
  if (!a.targetDeploymentId) return `Undo ${deployLabel(a.request.undoDeploymentId, svc)}: there is no earlier ${svc} deploy recorded to return to.`;
  return `Undo ${deployLabel(a.request.undoDeploymentId, svc)} = put ${svc} back on ${deployLabel(a.targetDeploymentId, svc)}. This reverts ${rev}.`;
}

export const MIGRATION_CLASS_TEXT: Record<MigrationClass, string> = {
  expand: 'adds something new; old code ignores it',
  contract: 'changes or removes something the older build still uses',
  destroy: 'deletes data; redeploying old code can’t bring it back',
  rewrite: 'rewrites existing rows; they stay rewritten after a rollback',
  unknown: 'not a statement shape Undo Horizon can classify',
};

export function evidenceText(e: Evidence, reason: Reason): { label: string; explain?: string; code?: string } {
  switch (e.kind) {
    case 'migration':
      return {
        label: `${e.ref}${e.line ? `:${e.line}` : ''}`,
        code: e.excerpt,
        explain: e.migrationClass ? `${capital(e.migrationClass)}: ${MIGRATION_CLASS_TEXT[e.migrationClass]}.` : undefined,
      };
    case 'format':
      return {
        label: `Saved-record format ${e.ref}`,
        explain: `${e.ref} is a format for records the app saves. Records already saved as ${e.ref} stay in the database after a rollback, so the older build must be able to read them.`,
      };
    case 'deploy':
      return { label: `Deploy ${deployLabel(e.ref)}`, explain: e.ref === reason.deploymentId ? undefined : 'A later deploy that relies on this change.' };
    case 'flag':
      return { label: `Feature flag ${e.ref}` };
    case 'config':
      return { label: `Config key ${e.ref}`, explain: 'A setting or environment variable the older build reads at startup.' };
    case 'irreversible':
      return { label: `One-way operation “${e.ref}”`, explain: 'Declared as already run. Redeploying code does not reverse it.' };
    case 'missing':
      return { label: `Missing: ${e.ref}`, explain: 'Missing evidence makes the verdict UNKNOWN, never SAFE.' };
  }
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * the evidence, so prose like "…0042_drop_legacy_ref.sql line 2: ALTER TABLE orders DROP COLUMN legacy_ref;" is
 * dropped while the plain explanation stays.
 */
export function detailWithoutEvidence(r: Reason): string {
  let d = r.detail ?? '';
  for (const e of r.evidence) {
    if (!e.excerpt || e.kind !== 'migration') continue;
    const ex = escapeRe(e.excerpt.trim().replace(/;$/, ''));
    const loc = `(?:${escapeRe(e.ref)}|${escapeRe(e.ref.split('/').pop() ?? e.ref)})(?:\\s+line\\s+\\d+|:\\d+)?`;
    d = d.replace(new RegExp(`\\s*(?:${loc}\\s*:\\s*)?${ex};?`, 'g'), '');
  }
  return d.replace(/\s{2,}/g, ' ').replace(/\s+([.,;:])/g, '$1').trim();
}

function capital(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
}

export const RULE_NAME: Record<string, string> = {
  'R0-input': 'Missing evidence',
  'R1-schema': 'Database change',
  'R2-format': 'Saved records',
  'R3-dependent': 'Another service depends on it',
  'R4-flag': 'Feature flag',
  'R5-config': 'Config change',
  'R6-irreversible': 'One-way operation',
};

export function pathTitle(p: UndoPath, a: Assessment): string {
  const svc = a.request.service;
  switch (p.kind) {
    case 'rollback':
      return `Roll back to ${deployLabel(p.targetDeploymentId ?? a.targetDeploymentId ?? '', svc)}`;
    case 'partial-rollback':
      return `Partial: roll back only to ${deployLabel(p.targetDeploymentId ?? '', svc)}`;
    case 'flag-off': {
      const flags = p.steps.filter((s) => s.flagKey).map((s) => s.flagKey);
      return `Turn off flag ${flags.join(', ')}`;
    }
    case 'fix-forward':
      return 'Fix forward';
  }
}

export function isSampleKey(k: string): boolean {
  return /^SAMPLE-\d+$/.test(k);
}

export const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;
export const SERVICE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Busiest service first (most deploys), then by name; deploys by seq ascending (rollout order). */
export function lanes(deployments: Deployment[]): { service: string; deploys: Deployment[] }[] {
  const by = new Map<string, Deployment[]>();
  for (const d of deployments) by.set(d.service, [...(by.get(d.service) ?? []), d]);
  return [...by.entries()]
    .map(([service, ds]) => ({ service, deploys: [...ds].sort((a, b) => a.seq - b.seq) }))
    .sort((a, b) => b.deploys.length - a.deploys.length || a.service.localeCompare(b.service));
}

const dtf = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' });
/** Deploy times are shown in UTC, labelled, so screenshots and the incident channel agree. */
export function shortTime(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? iso : `${dtf.format(t)} UTC`;
}

export function shortDigest(d: string): string {
  return d.slice(0, 12);
}

export function splitList(v: string): string[] {
  return v
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function newRequestKey(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c?.randomUUID) return c.randomUUID().replace(/-/g, '');
  return `rk${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

export const SAMPLE_VERSION_NAME = 'Undo Horizon sample';
export const SAMPLE_LABEL = 'undo-horizon-sample';
export const SAMPLE_ISSUE_TITLES = [
  'Checkout: charge sales tax by region',
  'Checkout: retire orders.legacy_ref and save orders as order.v2',
  'Billing: invoice v2 totals',
  'Checkout: CSS tweak on the order summary',
];

export const LIMITS_SENTENCE =
  'Covers only the changes recorded for these deploys. It can’t see side effects outside this list, such as emails sent or caches. Missing evidence gives UNKNOWN, never SAFE.';
