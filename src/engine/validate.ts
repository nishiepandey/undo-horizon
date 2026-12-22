// Validation for untrusted Deployment input (UI form, CI webtrigger, MCP).
// Returns a fresh, clean copy on success; unknown fields are rejected, never passed through.

import {
  LIMITS,
  type ConfigChange,
  type Dependency,
  type IrreversibleOp,
  type Deployment,
  type FlagChange,
  type FormatDeclaration,
  type MigrationFile,
  type ValidationIssue,
  type ValidationResult,
} from './types';
import { utf8Length } from './sha256';

export const ID_RE = /^[A-Za-z0-9._#:-]{1,64}$/;
export const SERVICE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** Jira issue key: project key (letter, then letters/digits/underscore) + positive number. */
export const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]{0,9}$/;
export const FORMAT_RE = /^[A-Za-z0-9._:@/+-]{1,64}$/;
export const FLAG_KEY_RE = /^[A-Za-z0-9._:/-]{1,64}$/;
/** Config key / env var, e.g. "TAX_REGION" or "payments.retry.max". */
export const CONFIG_KEY_RE = /^[A-Za-z0-9._:/@-]{1,128}$/;
export const OP_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
/** @deprecated Alias kept for callers; the caps now live in LIMITS (types.ts). */
export const EXTRA_LIMITS = {
  configChangesPerDeploy: LIMITS.configChangesPerDeploy,
  irreversibleOpsPerDeploy: LIMITS.irreversibleOpsPerDeploy,
} as const;
const OP_KINDS = new Set(['data-backfill', 'data-delete', 'external-contract', 'notification-sent', 'other']);
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

const DEPLOYMENT_KEYS = new Set([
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
  'source',
  'recordedBy',
]);

/**
 * Milliseconds since the Unix epoch for an ISO 8601 timestamp with offset, or null if invalid.
 * Computed by hand (no Date) so every runtime agrees, and impossible dates (Feb 30) are rejected.
 */
export function parseIsoMillis(s: string): number | null {
  const m = ISO_RE.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4]);
  const mi = Number(m[5]);
  const sec = m[6] === undefined ? 0 : Number(m[6]);
  const ms = m[7] === undefined ? 0 : Number((m[7] + '00').slice(0, 3));
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || sec > 59) return null;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const dim = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1]!;
  if (d < 1 || d > dim) return null;
  let offsetMin = 0;
  const tz = m[8]!;
  if (tz !== 'Z') {
    const oh = Number(tz.slice(1, 3));
    const om = Number(tz.slice(4, 6));
    if (oh > 23 || om > 59) return null;
    offsetMin = (tz[0] === '-' ? -1 : 1) * (oh * 60 + om);
  }
  // days_from_civil (Howard Hinnant)
  const yy = mo <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const mp = (mo + 9) % 12;
  const doy = Math.floor((153 * mp + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  const days = era * 146097 + doe - 719468;
  return days * 86400000 + h * 3600000 + mi * 60000 + sec * 1000 + ms - offsetMin * 60000;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function plainText(v: unknown, max: number): v is string {
  return typeof v === 'string' && v.length >= 1 && v.length <= max && !CONTROL_RE.test(v);
}

class Collector {
  readonly issues: ValidationIssue[] = [];
  add(path: string, message: string): void {
    this.issues.push({ path, message });
  }
}

function join(prefix: string, key: string | number): string {
  if (typeof key === 'number') return `${prefix}[${key}]`;
  return prefix ? `${prefix}.${key}` : key;
}

function checkUnknownKeys(o: Record<string, unknown>, allowed: Set<string>, at: string, c: Collector): void {
  for (const k of Object.keys(o)) {
    if (!allowed.has(k)) c.add(join(at, k), `Unknown field "${k}".`);
  }
}

function stringList(
  v: unknown,
  at: string,
  max: number,
  re: RegExp,
  what: string,
  c: Collector,
): string[] | undefined {
  if (!Array.isArray(v)) {
    c.add(at, `Must be a list of ${what}.`);
    return undefined;
  }
  if (v.length > max) {
    c.add(at, `At most ${max} ${what} allowed; got ${v.length}.`);
    return undefined;
  }
  const out: string[] = [];
  const seen = new Set<string>();
  v.forEach((x, i) => {
    if (typeof x !== 'string' || !re.test(x)) {
      c.add(join(at, i), `Not a valid ${what.replace(/s$/, '')}: ${JSON.stringify(typeof x === 'string' ? x.slice(0, 80) : x) ?? String(x)}.`);
    } else if (seen.has(x)) {
      c.add(join(at, i), `Duplicate ${what.replace(/s$/, '')} "${x}".`);
    } else {
      seen.add(x);
      out.push(x);
    }
  });
  return out;
}

function validateInto(input: unknown, at: string, c: Collector): Deployment | undefined {
  if (!isPlainObject(input)) {
    c.add(at || '(root)', 'A deployment must be a JSON object.');
    return undefined;
  }
  const before = c.issues.length;
  checkUnknownKeys(input, DEPLOYMENT_KEYS, at, c);

  const { id, service, seq, environment, deployedAt, source, recordedBy } = input;
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    c.add(join(at, 'id'), 'id must be 1-64 characters from A-Z a-z 0-9 . _ # : -');
  }
  if (typeof service !== 'string' || !SERVICE_RE.test(service)) {
    c.add(join(at, 'service'), 'service must start with a lowercase letter or digit and use only a-z, 0-9 and "-" (max 40).');
  }
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
    c.add(join(at, 'seq'), 'seq must be a whole number, 0 or more.');
  }
  if (!plainText(environment, 64)) {
    c.add(join(at, 'environment'), 'environment must be 1-64 printable characters.');
  }
  if (typeof deployedAt !== 'string' || parseIsoMillis(deployedAt) === null) {
    c.add(join(at, 'deployedAt'), 'deployedAt must be an ISO 8601 time with an offset, e.g. 2026-12-18T14:05:00Z.');
  }
  if (source !== 'sandbox' && source !== 'ci' && source !== 'manual') {
    c.add(join(at, 'source'), 'source must be "sandbox", "ci" or "manual".');
  }
  if (recordedBy !== undefined && !plainText(recordedBy, 128)) {
    c.add(join(at, 'recordedBy'), 'recordedBy must be 1-128 printable characters.');
  }

  const issueKeys = stringList(input.issueKeys, join(at, 'issueKeys'), LIMITS.issueKeysPerDeploy, ISSUE_KEY_RE, 'Jira issue keys', c);

  let commitRange: Deployment['commitRange'];
  if (input.commitRange !== undefined) {
    const cr = input.commitRange;
    if (!isPlainObject(cr)) {
      c.add(join(at, 'commitRange'), 'commitRange must be an object {from, to}.');
    } else {
      checkUnknownKeys(cr, new Set(['from', 'to']), join(at, 'commitRange'), c);
      const ok = (x: unknown): x is string => plainText(x, 128) && !/\s/.test(x);
      if (!ok(cr.from)) c.add(join(at, 'commitRange.from'), 'from must be a commit, tag or ref (1-128 characters, no spaces).');
      if (!ok(cr.to)) c.add(join(at, 'commitRange.to'), 'to must be a commit, tag or ref (1-128 characters, no spaces).');
      if (ok(cr.from) && ok(cr.to)) commitRange = { from: cr.from, to: cr.to };
    }
  }

  let migrations: MigrationFile[] | null | undefined;
  const mAt = join(at, 'migrations');
  if (input.migrations === null) {
    migrations = null;
  } else if (!Array.isArray(input.migrations)) {
    c.add(mAt, 'migrations must be a list (use [] for none, or null if unknown).');
  } else if (input.migrations.length > LIMITS.migrationsPerDeploy) {
    c.add(mAt, `At most ${LIMITS.migrationsPerDeploy} migration files allowed; got ${input.migrations.length}.`);
  } else {
    migrations = [];
    const paths = new Set<string>();
    input.migrations.forEach((f: unknown, i: number) => {
      const fAt = join(mAt, i);
      if (!isPlainObject(f)) {
        c.add(fAt, 'Each migration must be an object {path, sql}.');
        return;
      }
      checkUnknownKeys(f, new Set(['path', 'sql']), fAt, c);
      let ok = true;
      if (!plainText(f.path, 512)) {
        c.add(join(fAt, 'path'), 'path must be 1-512 printable characters.');
        ok = false;
      } else if (paths.has(f.path)) {
        c.add(join(fAt, 'path'), `Duplicate migration path "${f.path}".`);
        ok = false;
      }
      if (typeof f.sql !== 'string') {
        c.add(join(fAt, 'sql'), 'sql must be the file text.');
        ok = false;
      } else if (utf8Length(f.sql) > LIMITS.migrationBytes) {
        c.add(join(fAt, 'sql'), `Migration file is larger than ${LIMITS.migrationBytes / 1024} KiB.`);
        ok = false;
      }
      if (ok) {
        paths.add(f.path as string);
        migrations!.push({ path: f.path as string, sql: f.sql as string });
      }
    });
  }

  let formats: FormatDeclaration | null | undefined;
  const fmAt = join(at, 'formats');
  if (input.formats === null) {
    formats = null;
  } else if (input.formats !== undefined) {
    const fm = input.formats;
    if (!isPlainObject(fm)) {
      c.add(fmAt, 'formats must be {reads, writes}, null if unknown, or left out if not declared.');
    } else {
      checkUnknownKeys(fm, new Set(['reads', 'writes']), fmAt, c);
      const reads = stringList(fm.reads, join(fmAt, 'reads'), LIMITS.formatsPerSide, FORMAT_RE, 'format ids', c);
      const writes = stringList(fm.writes, join(fmAt, 'writes'), LIMITS.formatsPerSide, FORMAT_RE, 'format ids', c);
      if (reads && writes) formats = { reads, writes };
    }
  }

  let flags: FlagChange[] | undefined;
  const flAt = join(at, 'flags');
  if (!Array.isArray(input.flags)) {
    c.add(flAt, 'flags must be a list (use [] for none).');
  } else if (input.flags.length > LIMITS.flagsPerDeploy) {
    c.add(flAt, `At most ${LIMITS.flagsPerDeploy} flag changes allowed; got ${input.flags.length}.`);
  } else {
    flags = [];
    const keys = new Set<string>();
    input.flags.forEach((f: unknown, i: number) => {
      const fAt = join(flAt, i);
      if (!isPlainObject(f)) {
        c.add(fAt, 'Each flag change must be an object {key, state, guards}.');
        return;
      }
      checkUnknownKeys(f, new Set(['key', 'state', 'guards']), fAt, c);
      let ok = true;
      if (typeof f.key !== 'string' || !FLAG_KEY_RE.test(f.key)) {
        c.add(join(fAt, 'key'), 'Flag key must be 1-64 characters from A-Z a-z 0-9 . _ : / -');
        ok = false;
      } else if (keys.has(f.key)) {
        c.add(join(fAt, 'key'), `Flag "${f.key}" is listed twice in one deploy.`);
        ok = false;
      }
      if (f.state !== 'on' && f.state !== 'off') {
        c.add(join(fAt, 'state'), 'state must be "on" or "off".');
        ok = false;
      }
      const guards = stringList(f.guards, join(fAt, 'guards'), LIMITS.issueKeysPerDeploy, ISSUE_KEY_RE, 'Jira issue keys', c);
      if (ok && guards) {
        keys.add(f.key as string);
        flags!.push({ key: f.key as string, state: f.state as 'on' | 'off', guards });
      }
    });
  }

  let config: ConfigChange[] | null | undefined;
  const cAt = join(at, 'config');
  if (input.config === null) {
    config = null;
  } else if (input.config !== undefined) {
    if (!Array.isArray(input.config)) {
      c.add(cAt, 'config must be a list (use [] for none, null if unknown, or leave it out if not declared).');
    } else if (input.config.length > LIMITS.configChangesPerDeploy) {
      c.add(cAt, `At most ${LIMITS.configChangesPerDeploy} config changes allowed; got ${input.config.length}.`);
    } else {
      const list: ConfigChange[] = [];
      const keys = new Set<string>();
      input.config.forEach((x: unknown, i: number) => {
        const xAt = join(cAt, i);
        if (!isPlainObject(x)) {
          c.add(xAt, 'Each config change must be an object {key, change, to?, incompatible?}.');
          return;
        }
        checkUnknownKeys(x, new Set(['key', 'change', 'to', 'incompatible']), xAt, c);
        let ok = true;
        if (typeof x.key !== 'string' || !CONFIG_KEY_RE.test(x.key)) {
          c.add(join(xAt, 'key'), 'Config key must be 1-128 characters from A-Z a-z 0-9 . _ : / @ -');
          ok = false;
        } else if (keys.has(x.key)) {
          c.add(join(xAt, 'key'), `Config key "${x.key}" is listed twice in one deploy.`);
          ok = false;
        }
        const change = x.change;
        if (change !== 'added' && change !== 'removed' && change !== 'renamed' && change !== 'changed') {
          c.add(join(xAt, 'change'), 'change must be "added", "removed", "renamed" or "changed".');
          ok = false;
        }
        if (change === 'renamed') {
          if (typeof x.to !== 'string' || !CONFIG_KEY_RE.test(x.to)) {
            c.add(join(xAt, 'to'), 'A renamed key needs "to": the new key name.');
            ok = false;
          }
        } else if (x.to !== undefined) {
          c.add(join(xAt, 'to'), '"to" is only allowed when change is "renamed".');
          ok = false;
        }
        if (x.incompatible !== undefined) {
          if (typeof x.incompatible !== 'boolean') {
            c.add(join(xAt, 'incompatible'), 'incompatible must be true or false.');
            ok = false;
          } else if (change !== 'changed') {
            c.add(join(xAt, 'incompatible'), '"incompatible" is only allowed when change is "changed".');
            ok = false;
          }
        }
        if (ok) {
          keys.add(x.key as string);
          const cc: ConfigChange = { key: x.key as string, change: change as ConfigChange['change'] };
          if (change === 'renamed') cc.to = x.to as string;
          if (typeof x.incompatible === 'boolean') cc.incompatible = x.incompatible;
          list.push(cc);
        }
      });
      config = list;
    }
  }

  let irreversibleOps: IrreversibleOp[] | undefined;
  const oAt = join(at, 'irreversibleOps');
  if (input.irreversibleOps !== undefined) {
    if (!Array.isArray(input.irreversibleOps)) {
      c.add(oAt, 'irreversibleOps must be a list (use [] for none).');
    } else if (input.irreversibleOps.length > LIMITS.irreversibleOpsPerDeploy) {
      c.add(oAt, `At most ${LIMITS.irreversibleOpsPerDeploy} one-way operations allowed; got ${input.irreversibleOps.length}.`);
    } else {
      const list: IrreversibleOp[] = [];
      const ids = new Set<string>();
      input.irreversibleOps.forEach((x: unknown, i: number) => {
        const xAt = join(oAt, i);
        if (!isPlainObject(x)) {
          c.add(xAt, 'Each one-way operation must be an object {id, kind, description, issueKey?}.');
          return;
        }
        checkUnknownKeys(x, new Set(['id', 'kind', 'description', 'issueKey']), xAt, c);
        let ok = true;
        if (typeof x.id !== 'string' || !OP_ID_RE.test(x.id)) {
          c.add(join(xAt, 'id'), 'id must be 1-64 characters from A-Z a-z 0-9 . _ : -');
          ok = false;
        } else if (ids.has(x.id)) {
          c.add(join(xAt, 'id'), `One-way operation "${x.id}" is listed twice in one deploy.`);
          ok = false;
        }
        if (typeof x.kind !== 'string' || !OP_KINDS.has(x.kind)) {
          c.add(join(xAt, 'kind'), 'kind must be one of data-backfill, data-delete, external-contract, notification-sent, other.');
          ok = false;
        }
        if (!plainText(x.description, 200)) {
          c.add(join(xAt, 'description'), 'description must be 1-200 printable characters.');
          ok = false;
        }
        if (x.issueKey !== undefined && (typeof x.issueKey !== 'string' || !ISSUE_KEY_RE.test(x.issueKey))) {
          c.add(join(xAt, 'issueKey'), 'issueKey must be a Jira issue key such as PAY-21.');
          ok = false;
        }
        if (ok) {
          ids.add(x.id as string);
          const op: IrreversibleOp = {
            id: x.id as string,
            kind: x.kind as IrreversibleOp['kind'],
            description: x.description as string,
          };
          if (x.issueKey !== undefined) op.issueKey = x.issueKey as string;
          list.push(op);
        }
      });
      irreversibleOps = list;
    }
  }

  let dependsOn: Dependency[] | undefined;
  const dAt = join(at, 'dependsOn');
  if (!Array.isArray(input.dependsOn)) {
    c.add(dAt, 'dependsOn must be a list (use [] for none).');
  } else if (input.dependsOn.length > LIMITS.dependsOnPerDeploy) {
    c.add(dAt, `At most ${LIMITS.dependsOnPerDeploy} dependencies allowed; got ${input.dependsOn.length}.`);
  } else {
    dependsOn = [];
    const ids = new Set<string>();
    input.dependsOn.forEach((d: unknown, i: number) => {
      const eAt = join(dAt, i);
      if (!isPlainObject(d)) {
        c.add(eAt, 'Each dependency must be an object {deploymentId, reason?}.');
        return;
      }
      checkUnknownKeys(d, new Set(['deploymentId', 'reason']), eAt, c);
      let ok = true;
      if (typeof d.deploymentId !== 'string' || !ID_RE.test(d.deploymentId)) {
        c.add(join(eAt, 'deploymentId'), 'deploymentId must be a deployment id.');
        ok = false;
      } else if (d.deploymentId === id) {
        c.add(join(eAt, 'deploymentId'), 'A deployment cannot depend on itself.');
        ok = false;
      } else if (ids.has(d.deploymentId)) {
        c.add(join(eAt, 'deploymentId'), `Dependency on "${d.deploymentId}" is listed twice.`);
        ok = false;
      }
      if (d.reason !== undefined && !plainText(d.reason, 200)) {
        c.add(join(eAt, 'reason'), 'reason must be 1-200 printable characters.');
        ok = false;
      }
      if (ok) {
        ids.add(d.deploymentId as string);
        const dep: Dependency = { deploymentId: d.deploymentId as string };
        if (d.reason !== undefined) dep.reason = d.reason as string;
        dependsOn!.push(dep);
      }
    });
  }

  if (c.issues.length > before) return undefined;
  const out: Deployment = {
    id: id as string,
    service: service as string,
    seq: seq as number,
    environment: environment as string,
    deployedAt: deployedAt as string,
    issueKeys: issueKeys!,
    migrations: migrations!,
    flags: flags!,
    dependsOn: dependsOn!,
    source: source as Deployment['source'],
  };
  if (commitRange) out.commitRange = commitRange;
  if (formats !== undefined) out.formats = formats;
  if (config !== undefined) out.config = config;
  if (irreversibleOps !== undefined) out.irreversibleOps = irreversibleOps;
  if (recordedBy !== undefined) out.recordedBy = recordedBy as string;
  return out;
}

export function validateDeployment(input: unknown): ValidationResult<Deployment> {
  const c = new Collector();
  const value = validateInto(input, '', c);
  if (value === undefined || c.issues.length > 0) return { ok: false, issues: c.issues };
  return { ok: true, value };
}

export function validateLedger(input: unknown): ValidationResult<Deployment[]> {
  const c = new Collector();
  if (!Array.isArray(input)) {
    return { ok: false, issues: [{ path: '(root)', message: 'A ledger must be a list of deployments.' }] };
  }
  if (input.length > LIMITS.deploymentsPerLedger) {
    return {
      ok: false,
      issues: [{ path: '(root)', message: `At most ${LIMITS.deploymentsPerLedger} deployments per ledger; got ${input.length}.` }],
    };
  }
  const out: Deployment[] = [];
  const ids = new Map<string, number>();
  const seqs = new Map<string, number>();
  input.forEach((d: unknown, i: number) => {
    const v = validateInto(d, `[${i}]`, c);
    if (!v) return;
    const prevId = ids.get(v.id);
    if (prevId !== undefined) {
      c.add(`[${i}].id`, `Duplicate deployment id "${v.id}" (also at [${prevId}]).`);
      return;
    }
    const sk = `${v.service}\u0000${v.seq}`;
    const prevSeq = seqs.get(sk);
    if (prevSeq !== undefined) {
      c.add(`[${i}].seq`, `${v.service} already has a deploy with seq ${v.seq} (at [${prevSeq}]).`);
      return;
    }
    ids.set(v.id, i);
    seqs.set(sk, i);
    out.push(v);
  });
  if (c.issues.length > 0) return { ok: false, issues: c.issues };
  return { ok: true, value: out };
}
