// Change only by agreement: every field here is part of the resolver and MCP wire format.

export const ENGINE_VERSION = '2.0.0';

/** Severity order: UNSAFE > UNKNOWN > PARTIAL > SAFE. A missing input can never produce SAFE. */
export type Verdict = 'SAFE' | 'PARTIAL' | 'UNKNOWN' | 'UNSAFE';

export type DeploymentSource = 'sandbox' | 'ci' | 'manual';

export interface MigrationFile {
  /** Repo-relative path, e.g. "db/migrations/0042_drop_legacy_ref.sql". Non-.sql files are UNKNOWN unless annotated. */
  path: string;
  /** Full file text (<= 64 KiB). */
  sql: string;
}

export interface FlagChange {
  key: string;
  /** State after this deploy. */
  state: 'on' | 'off';
  /** Jira issue keys whose behaviour this flag gates. */
  guards: string[];
}

export interface FormatDeclaration {
  /** Durable formats this build can read, e.g. ["order.v1", "order.v2"]. */
  reads: string[];
  /** Durable formats this build persists. */
  writes: string[];
}

export interface ConfigChange {
  /** Config key / env var, e.g. "TAX_REGION" or "payments.retry.max". */
  key: string;
  /** What this deploy did to the key. "removed"/"renamed" break older code that still reads it. */
  change: 'added' | 'removed' | 'renamed' | 'changed';
  /** For renamed: the new key. */
  to?: string;
  /** For changed: true when the new value/format is not understood by older code (e.g. new enum value). */
  incompatible?: boolean;
}

export interface IrreversibleOp {
  /** Short id, e.g. "backfill-totals". */
  id: string;
  kind: 'data-backfill' | 'data-delete' | 'external-contract' | 'notification-sent' | 'other';
  /** One line, plain English. */
  description: string;
  /** Jira issue that owns it. */
  issueKey?: string;
}

export interface Dependency {
  /** The deploy this deploy relies on (normally another service's). */
  deploymentId: string;
  reason?: string;
}

export interface Deployment {
  /** Unique within a ledger, e.g. "checkout#1432". [A-Za-z0-9._#:-]{1,64} */
  id: string;
  /** Service name, [a-z0-9][a-z0-9-]{0,39}. */
  service: string;
  /** Strictly increasing per service; defines rollout order. */
  seq: number;
  environment: string;
  /** ISO 8601 with offset. */
  deployedAt: string;
  /** Jira issue keys shipped in this deploy (<= 50). */
  issueKeys: string[];
  commitRange?: { from: string; to: string };
  /**
   * Migrations that ran with this deploy.
   * []   = declared: no migrations.
   * null = evidence unavailable (e.g. CI could not read the range) -> UNKNOWN.
   */
  migrations: MigrationFile[] | null;
  /**
   * Durable-format declaration.
   * undefined = not declared (recorded as an assumption, rule R2 skipped for this deploy).
   * null      = evidence unavailable -> UNKNOWN.
   */
  formats?: FormatDeclaration | null;
  flags: FlagChange[];
  /**
   * Config/env changes made with this deploy.
   * []   = declared: none.  null = evidence unavailable -> UNKNOWN.  undefined = not declared (assumption recorded).
   */
  config?: ConfigChange[] | null;
  /** Declared one-way operations executed with/after this deploy (backfills, sent emails, partner API switches). */
  irreversibleOps?: IrreversibleOp[];
  dependsOn: Dependency[];
  source: DeploymentSource;
  /** Account ID or "ci" of whoever recorded it. */
  recordedBy?: string;
}

export interface AssessRequest {
  service: string;
  /** The deploy to undo. Rolling back means returning `service` to the latest deploy with a lower seq. */
  undoDeploymentId: string;
}

export type RuleId =
  | 'R0-input' // malformed / missing evidence
  | 'R1-schema' // migration incompatible with target code or destroys data
  | 'R2-format' // durable format written since target that target cannot read
  | 'R3-dependent' // another service deployed later relies on a reverted deploy
  | 'R4-flag' // flag-off alternative path
  | 'R5-config' // config key removed/renamed/incompatibly changed since target
  | 'R6-irreversible'; // declared one-way operation executed since target

export type ReasonSeverity = 'block' | 'unknown' | 'info';

export type MigrationClass = 'expand' | 'contract' | 'destroy' | 'rewrite' | 'unknown';

export interface Evidence {
  kind: 'migration' | 'format' | 'deploy' | 'flag' | 'missing' | 'config' | 'irreversible';
  /** Deployment id, file path, format id or flag key. */
  ref: string;
  /** 1-based line in the migration file, when kind = migration. */
  line?: number;
  /** <= 160 chars of the offending statement. */
  excerpt?: string;
  migrationClass?: MigrationClass;
}

export interface Reason {
  rule: RuleId;
  severity: ReasonSeverity;
  /** Deploy that introduced the problem. */
  deploymentId: string;
  /** Jira issue that owns the problem (first issue key of the producing deploy unless more specific). */
  issueKey?: string;
  /** One line, plain English, no jargon beyond the domain. */
  title: string;
  detail: string;
  evidence: Evidence[];
  /** True when a flag turned on in the reverted window gates `issueKey`. */
  mitigableByFlag?: string;
}

export type PathKind = 'rollback' | 'partial-rollback' | 'flag-off' | 'fix-forward';

export interface PathStep {
  action: 'redeploy' | 'flag-off' | 'hold' | 'fix-forward' | 'revert-dependent';
  service?: string;
  deploymentId?: string;
  flagKey?: string;
  text: string;
}

export interface UndoPath {
  kind: PathKind;
  verdict: Verdict;
  /** Deploy that would be running after this path (rollback kinds). */
  targetDeploymentId?: string;
  steps: PathStep[];
  why: string;
}

export interface Assessment {
  engineVersion: string;
  request: AssessRequest;
  /** Latest deploy of the service with seq < undo.seq; null when none (cannot roll back). */
  targetDeploymentId: string | null;
  /** Deploys of the service that a full rollback reverts, ascending seq. */
  revertedDeploymentIds: string[];
  /** Verdict for a full rollback to targetDeploymentId. */
  verdict: Verdict;
  /** Sorted: block, unknown, info; then by deployedAt, then deploymentId. */
  reasons: Reason[];
  /** Alternatives, safest first. Always contains 'fix-forward' as the last entry. */
  paths: UndoPath[];
  /** Declared assumptions this verdict depends on (always shown to the user). */
  assumptions: string[];
  /** Things this engine cannot see (always shown). */
  limitations: string[];
  /** sha256 hex of canonical JSON of {engineVersion, request, relevant deployments, verdict, reasons}. */
  digest: string;
}

export interface ValidationIssue {
  path: string;
  message: string;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; issues: ValidationIssue[] };

/** Hard limits for untrusted input (UI, webtrigger, MCP). */
export const LIMITS = {
  deploymentsPerLedger: 500,
  issueKeysPerDeploy: 50,
  migrationsPerDeploy: 50,
  migrationBytes: 65536,
  flagsPerDeploy: 50,
  formatsPerSide: 32,
  dependsOnPerDeploy: 20,
  configChangesPerDeploy: 50,
  irreversibleOpsPerDeploy: 20,
} as const;

/** Per service: how far back a rollback can still safely reach (the "undo horizon"). */
export interface UndoHorizon {
  service: string;
  /** Latest deploy of the service (what is running now). */
  currentDeploymentId: string;
  /**
   * The OLDEST earlier deploy you can roll back to with verdict SAFE, scanning back from current;
   * null when not even the previous deploy is SAFE.
   */
  safeBackTo: string | null;
  /**
   * The newest deploy whose undo is not SAFE: the "one-way door" that closed the horizon. In practice never null,
   * because the oldest deploy has nothing to return to (UNKNOWN); `startOfLedger` marks that case for the UI.
   */
  closedBy: { deploymentId: string; verdict: Verdict; topReason: string; issueKey?: string; startOfLedger?: boolean } | null;
  /** Verdict for undoing each deploy (rolling back to the one before it), newest first. */
  perDeploy: { deploymentId: string; verdict: Verdict }[];
  /** sha256 of canonical inputs + outputs. */
  digest: string;
}
