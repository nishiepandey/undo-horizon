// DEV_ENGINE_STUB: DEV HARNESS AND TESTS ONLY. Never bundled for Forge (see src/engine.ts).
// rewritten. It follows the SPEC rules closely enough to drive the UI, but it is NOT the product engine:
// the dev bar and LoadedEngine.kind say so whenever any function comes from here.
import {
  ENGINE_VERSION,
  LIMITS,
  type Assessment,
  type AssessRequest,
  type Deployment,
  type Evidence,
  type MigrationClass,
  type Reason,
  type UndoHorizon,
  type UndoPath,
  type ValidationIssue,
  type ValidationResult,
  type Verdict,
} from '@engine/types';

// ---------- canonical JSON + sha256 (pure JS) ----------
export function canonicalJson(v: unknown): string {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(',')}}`;
}

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
export function sha256Hex(s: string): string {
  const bytes = new TextEncoder().encode(s);
  const len = bytes.length;
  const padded = new Uint8Array(((len + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[len] = 0x80;
  const bits = len * 8;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 4, bits >>> 0);
  dv.setUint32(padded.length - 8, Math.floor(bits / 2 ** 32));
  const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const W = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = W[i - 15]!;
      const b = W[i - 2]!;
      const s0 = rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3);
      const s1 = rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10);
      W[i] = (W[i - 16]! + s0 + W[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i]! + W[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0]! + a) >>> 0;
    H[1] = (H[1]! + b) >>> 0;
    H[2] = (H[2]! + c) >>> 0;
    H[3] = (H[3]! + d) >>> 0;
    H[4] = (H[4]! + e) >>> 0;
    H[5] = (H[5]! + f) >>> 0;
    H[6] = (H[6]! + g) >>> 0;
    H[7] = (H[7]! + h) >>> 0;
  }
  return H.map((x) => x.toString(16).padStart(8, '0')).join('');
}

// ---------- validation ----------
const ID_RE = /^[A-Za-z0-9._#:-]{1,64}$/;
const SERVICE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ISSUE_RE = /^[A-Z][A-Z0-9_]+-\d+$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

function isObj(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}
function strList(v: unknown, path: string, max: number, re: RegExp | null, issues: ValidationIssue[], what: string) {
  if (!Array.isArray(v)) return issues.push({ path, message: `${what} must be a list.` });
  if (v.length > max) issues.push({ path, message: `At most ${max} ${what}.` });
  v.forEach((s, i) => {
    if (typeof s !== 'string' || !s.trim()) issues.push({ path: `${path}[${i}]`, message: `Empty value in ${what}.` });
    else if (re && !re.test(s)) issues.push({ path: `${path}[${i}]`, message: `“${s}” is not a valid ${what.replace(/s$/, '')}.` });
  });
}

export function validateDeployment(input: unknown): ValidationResult<Deployment> {
  const issues: ValidationIssue[] = [];
  if (!isObj(input)) return { ok: false, issues: [{ path: '', message: 'A deployment must be an object.' }] };
  const d = input;
  if (typeof d.id !== 'string' || !ID_RE.test(d.id)) issues.push({ path: 'id', message: 'Deploy id: 1–64 letters, digits or . _ # : -' });
  if (typeof d.service !== 'string' || !SERVICE_RE.test(d.service)) issues.push({ path: 'service', message: 'Service: lowercase letters, digits and dashes, starting with a letter or digit (max 40).' });
  if (typeof d.seq !== 'number' || !Number.isInteger(d.seq) || d.seq < 0) issues.push({ path: 'seq', message: 'Sequence must be a whole number, 0 or more.' });
  if (typeof d.environment !== 'string' || !d.environment.trim()) issues.push({ path: 'environment', message: 'Environment is required.' });
  if (typeof d.deployedAt !== 'string' || !ISO_RE.test(d.deployedAt) || Number.isNaN(Date.parse(d.deployedAt))) issues.push({ path: 'deployedAt', message: 'Deploy time must be a date and time with a time zone.' });
  strList(d.issueKeys, 'issueKeys', LIMITS.issueKeysPerDeploy, ISSUE_RE, issues, 'issue keys');
  if (d.migrations !== null) {
    if (!Array.isArray(d.migrations)) issues.push({ path: 'migrations', message: 'Migrations must be a list, or null when unknown.' });
    else {
      if (d.migrations.length > LIMITS.migrationsPerDeploy) issues.push({ path: 'migrations', message: `At most ${LIMITS.migrationsPerDeploy} migration files.` });
      d.migrations.forEach((m, i) => {
        if (!isObj(m) || typeof m.path !== 'string' || !m.path.trim()) issues.push({ path: `migrations[${i}].path`, message: 'File path is required.' });
        if (!isObj(m) || typeof m.sql !== 'string') issues.push({ path: `migrations[${i}].sql`, message: 'Paste the file contents.' });
        else if (new TextEncoder().encode(m.sql).length > LIMITS.migrationBytes) issues.push({ path: `migrations[${i}].sql`, message: 'File is larger than 64 KiB.' });
        else if (!m.sql.trim()) issues.push({ path: `migrations[${i}].sql`, message: 'Paste the file contents.' });
      });
    }
  }
  if (d.formats !== undefined && d.formats !== null) {
    if (!isObj(d.formats)) issues.push({ path: 'formats', message: 'Formats must list reads and writes.' });
    else {
      strList(d.formats.reads, 'formats.reads', LIMITS.formatsPerSide, null, issues, 'formats read');
      strList(d.formats.writes, 'formats.writes', LIMITS.formatsPerSide, null, issues, 'formats written');
    }
  }
  if (!Array.isArray(d.flags)) issues.push({ path: 'flags', message: 'Flags must be a list.' });
  else {
    if (d.flags.length > LIMITS.flagsPerDeploy) issues.push({ path: 'flags', message: `At most ${LIMITS.flagsPerDeploy} flags.` });
    d.flags.forEach((f, i) => {
      if (!isObj(f) || typeof f.key !== 'string' || !f.key.trim()) issues.push({ path: `flags[${i}].key`, message: 'Flag key is required.' });
      if (!isObj(f) || (f.state !== 'on' && f.state !== 'off')) issues.push({ path: `flags[${i}].state`, message: 'Flag state must be on or off.' });
      if (isObj(f)) strList(f.guards, `flags[${i}].guards`, LIMITS.issueKeysPerDeploy, ISSUE_RE, issues, 'issue keys');
    });
  }
  if (d.config !== undefined && d.config !== null) {
    if (!Array.isArray(d.config)) issues.push({ path: 'config', message: 'Config changes must be a list.' });
    else
      d.config.forEach((c, i) => {
        if (!isObj(c) || typeof c.key !== 'string' || !c.key.trim()) issues.push({ path: `config[${i}].key`, message: 'Config key is required.' });
        if (!isObj(c) || !['added', 'removed', 'renamed', 'changed'].includes(String(c.change))) issues.push({ path: `config[${i}].change`, message: 'Pick what changed.' });
        else if (c.change === 'renamed' && (typeof c.to !== 'string' || !c.to.trim())) issues.push({ path: `config[${i}].to`, message: 'Give the new key name.' });
      });
  }
  if (d.irreversibleOps !== undefined) {
    if (!Array.isArray(d.irreversibleOps)) issues.push({ path: 'irreversibleOps', message: 'One-way operations must be a list.' });
    else
      d.irreversibleOps.forEach((o, i) => {
        if (!isObj(o) || typeof o.id !== 'string' || !ID_RE.test(o.id)) issues.push({ path: `irreversibleOps[${i}].id`, message: 'Short id required (letters, digits, dashes).' });
        if (!isObj(o) || typeof o.description !== 'string' || !o.description.trim()) issues.push({ path: `irreversibleOps[${i}].description`, message: 'Describe what was done.' });
        if (isObj(o) && o.issueKey !== undefined && (typeof o.issueKey !== 'string' || !ISSUE_RE.test(o.issueKey))) issues.push({ path: `irreversibleOps[${i}].issueKey`, message: 'Not a valid issue key.' });
      });
  }
  if (!Array.isArray(d.dependsOn)) issues.push({ path: 'dependsOn', message: 'Depends-on must be a list.' });
  else {
    if (d.dependsOn.length > LIMITS.dependsOnPerDeploy) issues.push({ path: 'dependsOn', message: `At most ${LIMITS.dependsOnPerDeploy} dependencies.` });
    d.dependsOn.forEach((x, i) => {
      if (!isObj(x) || typeof x.deploymentId !== 'string' || !ID_RE.test(x.deploymentId)) issues.push({ path: `dependsOn[${i}].deploymentId`, message: 'Pick the deploy this one relies on.' });
    });
  }
  if (!['sandbox', 'ci', 'manual'].includes(String(d.source))) issues.push({ path: 'source', message: 'Unknown source.' });
  return issues.length ? { ok: false, issues } : { ok: true, value: d as unknown as Deployment };
}

export function validateLedger(input: unknown): ValidationResult<Deployment[]> {
  if (!Array.isArray(input)) return { ok: false, issues: [{ path: '', message: 'Ledger must be a list.' }] };
  const issues: ValidationIssue[] = [];
  if (input.length > LIMITS.deploymentsPerLedger) issues.push({ path: '', message: `At most ${LIMITS.deploymentsPerLedger} deploys.` });
  const ids = new Set<string>();
  const seqs = new Set<string>();
  input.forEach((d, i) => {
    const r = validateDeployment(d);
    if (!r.ok) for (const x of r.issues) issues.push({ path: `[${i}].${x.path}`, message: x.message });
    else {
      if (ids.has(r.value.id)) issues.push({ path: `[${i}].id`, message: `A deploy with id ${r.value.id} already exists.` });
      const s = `${r.value.service}#${r.value.seq}`;
      if (seqs.has(s)) issues.push({ path: `[${i}].seq`, message: `${r.value.service} already has a deploy with sequence ${r.value.seq}.` });
      ids.add(r.value.id);
      seqs.add(s);
    }
  });
  return issues.length ? { ok: false, issues } : { ok: true, value: input as Deployment[] };
}

// ---------- SQL ----------
interface Stmt {
  text: string;
  line: number;
}
export function splitStatements(sql: string): Stmt[] {
  const out: Stmt[] = [];
  let buf = '';
  let line = 1;
  let start = 0;
  let i = 0;
  const push = () => {
    if (buf.trim()) out.push({ text: buf.trim(), line: start || line });
    buf = '';
    start = 0;
  };
  while (i < sql.length) {
    const ch = sql[i]!;
    const two = sql.slice(i, i + 2);
    if (two === '--') {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end;
      continue;
    }
    if (two === '/*') {
      const end = sql.indexOf('*/', i + 2);
      const chunk = sql.slice(i, end === -1 ? sql.length : end + 2);
      line += chunk.split('\n').length - 1;
      i += chunk.length;
      continue;
    }
    if (ch === "'" || ch === '"' || two === '$$') {
      const close = two === '$$' ? '$$' : ch;
      const end = sql.indexOf(close, i + close.length);
      const chunk = sql.slice(i, end === -1 ? sql.length : end + close.length);
      if (!start && chunk.trim()) start = line;
      buf += chunk;
      line += chunk.split('\n').length - 1;
      i += chunk.length;
      continue;
    }
    if (ch === ';') {
      push();
      i++;
      continue;
    }
    if (ch === '\n') line++;
    else if (!start && ch.trim()) start = line;
    buf += ch;
    i++;
  }
  push();
  return out;
}

function classify(text: string, annotated: boolean): { cls: MigrationClass; what: string } {
  const s = text.replace(/\s+/g, ' ').trim();
  const u = s.toUpperCase();
  const obj = (re: RegExp) => re.exec(s)?.[1]?.replace(/"/g, '') ?? 'an object';
  if (/^(DELETE|TRUNCATE)\b/.test(u)) return { cls: 'destroy', what: `deletes rows from ${obj(/(?:FROM|TRUNCATE(?: TABLE)?)\s+([\w."]+)/i)}` };
  if (/^DROP TABLE\b/.test(u)) return { cls: 'destroy', what: `drops table ${obj(/DROP TABLE (?:IF EXISTS )?([\w."]+)/i)}` };
  if (/\bDROP COLUMN\b/.test(u)) return { cls: 'destroy', what: `drops column ${obj(/ALTER TABLE ([\w."]+)/i)}.${obj(/DROP COLUMN (?:IF EXISTS )?([\w"]+)/i)}` };
  if (/\bRENAME\b/.test(u)) return { cls: 'contract', what: 'renames something older code still uses' };
  if (/\bALTER COLUMN\b.*\b(TYPE|SET NOT NULL)\b/.test(u)) return { cls: 'contract', what: 'changes a column older code still writes' };
  if (/\bADD CONSTRAINT\b/.test(u)) return { cls: 'contract', what: 'adds a rule older code may break' };
  if (/^DROP VIEW\b/.test(u)) return { cls: 'contract', what: 'drops a view' };
  if (/\bADD COLUMN\b/.test(u)) {
    if (/\bNOT NULL\b/.test(u) && !/\bDEFAULT\b/.test(u)) return { cls: 'contract', what: 'adds a required column older code does not fill' };
    return { cls: 'expand', what: 'adds an optional column' };
  }
  if (/^(CREATE (UNIQUE )?INDEX|CREATE TABLE|COMMENT ON|CREATE (OR REPLACE )?VIEW|GRANT)\b/.test(u)) return { cls: 'expand', what: 'adds something new' };
  if (/^UPDATE\b/.test(u)) return annotated ? { cls: 'expand', what: 'rewrites rows (declared expand-only)' } : { cls: 'rewrite', what: `rewrites rows in ${obj(/UPDATE ([\w."]+)/i)}` };
  return annotated ? { cls: 'expand', what: 'declared expand-only' } : { cls: 'unknown', what: 'is not a statement Undo Horizon can classify' };
}

export function classifyMigration(file: { path: string; sql: string }) {
  const lines = file.sql.split('\n');
  return splitStatements(file.sql).map((st) => {
    const prev = (lines[st.line - 2] ?? '').trim().toLowerCase();
    const annotated = prev === '-- backstep: expand-only';
    const c = classify(st.text, annotated);
    return { line: st.line, excerpt: st.text.replace(/\s+/g, ' ').slice(0, 160), migrationClass: c.cls, what: c.what, annotated };
  });
}

// ---------- assess ----------
const SEV_RANK = { block: 0, unknown: 1, info: 2 } as const;
const label = (id: string) => id.replace('#', ' #');

function baseAssess(ledger: Deployment[], req: AssessRequest) {
  const reasons: Reason[] = [];
  const assumptions = new Set<string>(['Ledger order reflects real rollout order.', 'Migrations are not reverted by redeploying old code.']);
  const undo = ledger.find((d) => d.id === req.undoDeploymentId);
  const same = ledger.filter((d) => d.service === req.service).sort((a, b) => a.seq - b.seq);
  if (!undo || undo.service !== req.service) {
    reasons.push({ rule: 'R0-input', severity: 'unknown', deploymentId: req.undoDeploymentId, title: `No deploy ${req.undoDeploymentId} recorded for ${req.service}`, detail: 'Pick a recorded deploy.', evidence: [{ kind: 'missing', ref: req.undoDeploymentId }] });
    return { reasons, assumptions, target: null as Deployment | null, reverted: [] as Deployment[], undo: undefined };
  }
  const target = [...same].reverse().find((d) => d.seq < undo.seq) ?? null;
  const reverted = same.filter((d) => d.seq >= undo.seq);
  const revIds = new Set(reverted.map((d) => d.id));
  const t = target ? label(target.id) : 'the earlier build';
  const owner = (d: Deployment) => d.issueKeys[0];

  if (!target) reasons.push({ rule: 'R0-input', severity: 'unknown', deploymentId: undo.id, title: 'No earlier deploy to return to', detail: `${label(undo.id)} is the oldest recorded deploy of ${undo.service}.`, evidence: [{ kind: 'missing', ref: undo.id }] });
  else if (target.migrations === null)
    reasons.push({ rule: 'R0-input', severity: 'info', deploymentId: target.id, issueKey: owner(target), title: `The target build’s own migrations are unverified (${label(target.id)})`, detail: 'CI could not read its migrations. This does not change the verdict.', evidence: [{ kind: 'missing', ref: target.id }] });

  for (const d of reverted) {
    if (d.migrations === null) reasons.push({ rule: 'R0-input', severity: 'unknown', deploymentId: d.id, issueKey: owner(d), title: `Migrations for ${label(d.id)} are missing`, detail: 'CI could not read which migrations ran, so this can’t be checked.', evidence: [{ kind: 'missing', ref: `${d.id} migrations` }] });
    if (d.formats === null) reasons.push({ rule: 'R0-input', severity: 'unknown', deploymentId: d.id, issueKey: owner(d), title: `Saved-data formats for ${label(d.id)} are missing`, detail: 'CI could not say which record formats this build writes.', evidence: [{ kind: 'missing', ref: `${d.id} formats` }] });
    if (d.config === null) reasons.push({ rule: 'R0-input', severity: 'unknown', deploymentId: d.id, issueKey: owner(d), title: `Config changes for ${label(d.id)} are missing`, detail: 'CI could not say which config keys changed.', evidence: [{ kind: 'missing', ref: `${d.id} config` }] });
    if (d.config === undefined) assumptions.add(`config changes not declared for ${d.id}`);
    // R1
    for (const f of d.migrations ?? []) {
      if (!/\.sql$/i.test(f.path)) {
        reasons.push({ rule: 'R1-schema', severity: 'unknown', deploymentId: d.id, issueKey: owner(d), title: `${f.path} is not SQL, so it can’t be checked`, detail: 'Only .sql migrations are classified.', evidence: [{ kind: 'migration', ref: f.path, migrationClass: 'unknown' }] });
        continue;
      }
      for (const st of classifyMigration(f)) {
        if (st.annotated) assumptions.add(`${f.path}:${st.line} declared expand-only by author`);
        const ev: Evidence = { kind: 'migration', ref: f.path, line: st.line, excerpt: st.excerpt, migrationClass: st.migrationClass };
        if (st.migrationClass === 'destroy')
          reasons.push({ rule: 'R1-schema', severity: 'block', deploymentId: d.id, issueKey: owner(d), title: `A migration ${st.what}; redeploying ${t} can’t bring the data back`, detail: `${t} still expects it.`, evidence: [ev] });
        else if (st.migrationClass === 'contract')
          reasons.push({ rule: 'R1-schema', severity: 'block', deploymentId: d.id, issueKey: owner(d), title: `A migration ${st.what}; ${t} code still expects the old shape`, detail: 'The schema stays changed after a redeploy.', evidence: [ev] });
        else if (st.migrationClass === 'rewrite')
          reasons.push({ rule: 'R1-schema', severity: 'unknown', deploymentId: d.id, issueKey: owner(d), title: `A migration ${st.what}; confirm ${t} can handle them`, detail: 'Rewritten rows stay rewritten after a redeploy.', evidence: [ev] });
        else if (st.migrationClass === 'unknown')
          reasons.push({ rule: 'R1-schema', severity: 'unknown', deploymentId: d.id, issueKey: owner(d), title: `A migration statement can’t be classified`, detail: 'Stored procedures and dynamic SQL are not checked.', evidence: [ev] });
      }
    }
    // R5
    for (const c of d.config ?? []) {
      if (c.change === 'removed' || c.change === 'renamed' || (c.change === 'changed' && c.incompatible))
        reasons.push({
          rule: 'R5-config',
          severity: 'block',
          deploymentId: d.id,
          issueKey: owner(d),
          title: c.change === 'removed' ? `Config key ${c.key} was removed; ${t} still reads it` : c.change === 'renamed' ? `Config key ${c.key} was renamed to ${c.to}; ${t} still reads the old name` : `Config key ${c.key} now holds a value ${t} doesn’t understand`,
          detail: 'Restore the key before rolling back.',
          evidence: [{ kind: 'config', ref: c.key }],
        });
    }
    // R6
    for (const op of d.irreversibleOps ?? [])
      reasons.push({ rule: 'R6-irreversible', severity: 'block', deploymentId: d.id, issueKey: op.issueKey ?? owner(d), title: `${op.description} cannot be undone by redeploying`, detail: `Declared one-way operation (${op.kind}).`, evidence: [{ kind: 'irreversible', ref: op.id }] });
  }

  // R2
  const declared = same.filter((d) => d.formats !== undefined);
  if (declared.length === 0) assumptions.add('no durable-format declarations; format compatibility not checked');
  else if (target) {
    const last = reverted[reverted.length - 1]!;
    const retained: string[] = [];
    for (const d of same) if (d.seq <= last.seq && d.formats) for (const w of d.formats.writes) if (!retained.includes(w)) retained.push(w);
    const anyRevertedWrites = reverted.some((d) => d.formats && d.formats.writes.length);
    if (target.formats === undefined && anyRevertedWrites)
      reasons.push({ rule: 'R2-format', severity: 'unknown', deploymentId: target.id, title: `It’s not declared which saved-record formats ${t} can read`, detail: 'Declare reads for the target build.', evidence: [{ kind: 'missing', ref: `${target.id} formats.reads` }] });
    else if (target.formats) {
      for (const f of retained.filter((x) => !target.formats!.reads.includes(x))) {
        const producer = reverted.find((d) => d.formats?.writes.includes(f)) ?? same.find((d) => d.formats?.writes.includes(f))!;
        reasons.push({ rule: 'R2-format', severity: 'block', deploymentId: producer.id, issueKey: owner(producer), title: `Records saved as ${f} stay in the database, and ${t} can’t read them`, detail: `${label(producer.id)} started writing ${f}.`, evidence: [{ kind: 'format', ref: f }, { kind: 'deploy', ref: producer.id }] });
      }
    }
    if (last.formats) {
      const broken = retained.filter((x) => !last.formats!.reads.includes(x));
      if (broken.length) reasons.push({ rule: 'R2-format', severity: 'info', deploymentId: last.id, title: `Already broken going forward: ${label(last.id)} can’t read ${broken.join(', ')}`, detail: 'This is true with or without a rollback.', evidence: broken.map((f) => ({ kind: 'format' as const, ref: f })) });
    }
  }

  // R3
  for (const o of ledger) {
    if (o.service === req.service || o.deployedAt < undo.deployedAt) continue;
    for (const dep of o.dependsOn)
      if (revIds.has(dep.deploymentId))
        reasons.push({ rule: 'R3-dependent', severity: 'block', deploymentId: o.id, issueKey: owner(o), title: `${label(o.id)} relies on ${label(dep.deploymentId)}${dep.reason ? ` (${dep.reason})` : ''}`, detail: `Roll back ${label(o.id)} first, or keep ${label(dep.deploymentId)}.`, evidence: [{ kind: 'deploy', ref: o.id }] });
  }

  // R4
  for (const r of reasons) {
    if (!r.issueKey || r.severity !== 'block') continue;
    if (r.rule === 'R6-irreversible') {
      const op = reverted.flatMap((d) => d.irreversibleOps ?? []).find((x) => r.title.startsWith(x.description));
      if (op && (op.kind === 'data-delete' || op.kind === 'external-contract')) continue;
    }
    for (const d of reverted)
      for (const f of d.flags)
        if (f.state === 'on' && f.guards.includes(r.issueKey) && !same.some((x) => x.seq > d.seq && x.flags.some((y) => y.key === f.key && y.state === 'off'))) r.mitigableByFlag = f.key;
  }
  const at = (id: string) => ledger.find((d) => d.id === id)?.deployedAt ?? '';
  reasons.sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity] || at(a.deploymentId).localeCompare(at(b.deploymentId)) || a.deploymentId.localeCompare(b.deploymentId));
  return { reasons, assumptions, target, reverted, undo };
}

function verdictOf(reasons: Reason[]): Verdict {
  const blocks = reasons.filter((r) => r.severity === 'block');
  if (blocks.some((r) => !r.mitigableByFlag)) return 'UNSAFE';
  if (blocks.length) return 'PARTIAL';
  if (reasons.some((r) => r.severity === 'unknown')) return 'UNKNOWN';
  return 'SAFE';
}

const LIMITATIONS = [
  'Cannot see data-only side effects outside migrations (queues, caches, external APIs, emails sent).',
  'Classifies SQL by statement shape; stored procedures and dynamic SQL are UNKNOWN.',
  'Verdict covers the declared ledger only.',
];

export function assess(ledger: Deployment[], req: AssessRequest): Assessment {
  const { reasons, assumptions, target, reverted, undo } = baseAssess(ledger, req);
  let verdict = verdictOf(reasons);
  const paths: UndoPath[] = [];
  if (verdict === 'SAFE' && target) paths.push({ kind: 'rollback', verdict: 'SAFE', targetDeploymentId: target.id, steps: [{ action: 'redeploy', service: req.service, deploymentId: target.id, text: `Redeploy ${label(target.id)}.` }], why: 'Nothing recorded since then blocks it.' });
  if (undo && verdict !== 'SAFE') {
    // Scan from the latest deploy backwards; the first SAFE undo gives the partial path.
    const later = reverted.filter((d) => d.seq > undo.seq).reverse();
    for (const L of later) {
      const sub = baseAssess(ledger, { service: req.service, undoDeploymentId: L.id });
      if (verdictOf(sub.reasons) === 'SAFE' && sub.target) {
        paths.push({ kind: 'partial-rollback', verdict: 'SAFE', targetDeploymentId: sub.target.id, steps: [{ action: 'redeploy', service: req.service, deploymentId: sub.target.id, text: `Redeploy ${label(sub.target.id)} (undoes only ${sub.reverted.map((d) => label(d.id)).join(', ')}).` }], why: `Avoids ${reasons.filter((r) => r.severity !== 'info').length} of the reasons above, but keeps ${label(undo.id)} running.` });
        break;
      }
    }
  }
  const flags = [...new Set(reasons.map((r) => r.mitigableByFlag).filter((x): x is string => !!x))];
  if (flags.length) paths.push({ kind: 'flag-off', verdict: 'PARTIAL', steps: [...flags.map((k) => ({ action: 'flag-off' as const, flagKey: k, text: `Turn flag ${k} off.` })), { action: 'hold', text: `Keep ${undo ? label(undo.id) : 'the deploy'} running.` }], why: 'Switches off the new behaviour without touching data.' });
  const owners = [...new Set(reasons.filter((r) => r.severity === 'block').map((r) => r.issueKey).filter(Boolean))];
  paths.push({ kind: 'fix-forward', verdict: 'UNKNOWN', steps: [{ action: 'fix-forward', text: owners.length ? `Ship a fix forward. Owners: ${owners.join(', ')}.` : 'Ship a fix forward.' }], why: 'Always possible; nothing is undone.' });
  if (verdict === 'UNKNOWN' && paths.some((p) => p.kind === 'partial-rollback')) verdict = 'PARTIAL';
  const relevant = [...ledger].sort((a, b) => a.id.localeCompare(b.id));
  const digest = sha256Hex(canonicalJson({ engineVersion: ENGINE_VERSION, request: req, deployments: relevant, verdict, reasons }));
  return { engineVersion: ENGINE_VERSION, request: req, targetDeploymentId: target?.id ?? null, revertedDeploymentIds: reverted.map((d) => d.id), verdict, reasons, paths, assumptions: [...assumptions], limitations: LIMITATIONS, digest };
}

export function undoHorizon(ledger: Deployment[], service: string): UndoHorizon {
  const same = ledger.filter((d) => d.service === service).sort((a, b) => b.seq - a.seq);
  const perDeploy = same.map((d) => {
    const a = assess(ledger, { service, undoDeploymentId: d.id });
    return { deploymentId: d.id, verdict: a.verdict, a };
  });
  let safeBackTo: string | null = null;
  let closedBy: UndoHorizon['closedBy'] = null;
  for (const p of perDeploy) {
    if (p.verdict === 'SAFE') safeBackTo = p.a.targetDeploymentId;
    else {
      const top = p.a.reasons.find((r) => r.severity !== 'info') ?? p.a.reasons[0];
      closedBy = { deploymentId: p.deploymentId, verdict: p.verdict, topReason: top?.title ?? p.verdict, ...(top?.issueKey ? { issueKey: top.issueKey } : {}) };
      break;
    }
  }
  const pd = perDeploy.map(({ deploymentId, verdict }) => ({ deploymentId, verdict }));
  return { service, currentDeploymentId: same[0]?.id ?? '', safeBackTo, closedBy, perDeploy: pd, digest: sha256Hex(canonicalJson({ service, ledger: [...ledger].sort((a, b) => a.id.localeCompare(b.id)), pd, safeBackTo, closedBy })) };
}

export function sampleLedger(): Deployment[] {
  const at = (h: number, m = 0) => `2026-12-20T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+00:00`;
  const base = { environment: 'production', source: 'sandbox' as const, flags: [], dependsOn: [] };
  return [
    { ...base, id: 'checkout#1428', service: 'checkout', seq: 1428, deployedAt: at(8), issueKeys: ['SAMPLE-1'], migrations: [], formats: { reads: ['order.v1'], writes: ['order.v1'] }, config: [] },
    { ...base, id: 'checkout#1429', service: 'checkout', seq: 1429, deployedAt: at(9), issueKeys: ['SAMPLE-1'], migrations: [{ path: 'db/migrations/0040_orders_tax_region_idx.sql', sql: 'CREATE INDEX CONCURRENTLY orders_tax_region_idx\n  ON orders (tax_region);\n' }], config: [] },
    { ...base, id: 'checkout#1430', service: 'checkout', seq: 1430, deployedAt: at(10), issueKeys: ['SAMPLE-1'], migrations: null, config: [] },
    { ...base, id: 'checkout#1431', service: 'checkout', seq: 1431, deployedAt: at(11), issueKeys: ['SAMPLE-2'], migrations: [{ path: 'db/migrations/0041_add_legacy_ref_v2.sql', sql: 'ALTER TABLE orders ADD COLUMN legacy_ref_v2 text NULL;\n' }], formats: { reads: ['order.v1'], writes: ['order.v1'] }, config: [{ key: 'LEGACY_REF_MODE', change: 'removed' }] },
    {
      ...base,
      id: 'checkout#1432',
      service: 'checkout',
      seq: 1432,
      deployedAt: at(14, 5),
      issueKeys: ['SAMPLE-2'],
      migrations: [{ path: 'db/migrations/0042_drop_legacy_ref.sql', sql: '-- legacy_ref was replaced by legacy_ref_v2 in 0041\nALTER TABLE orders DROP COLUMN legacy_ref;\n' }],
      formats: { reads: ['order.v1', 'order.v2'], writes: ['order.v2'] },
      flags: [{ key: 'new-checkout', state: 'on', guards: ['SAMPLE-2'] }],
      config: [],
    },
    { ...base, id: 'checkout#1433', service: 'checkout', seq: 1433, deployedAt: at(16), issueKeys: ['SAMPLE-3'], migrations: [], config: [] },
    { ...base, id: 'billing#86', service: 'billing', seq: 86, deployedAt: at(7), issueKeys: ['SAMPLE-7'], migrations: [], config: [] },
    { ...base, id: 'billing#87', service: 'billing', seq: 87, deployedAt: at(12), issueKeys: ['SAMPLE-7'], migrations: [], config: [], irreversibleOps: [{ id: 'backfill-invoices', kind: 'data-backfill', description: 'Backfilled invoice.v2 totals for all open invoices', issueKey: 'SAMPLE-7' }] },
    { ...base, id: 'billing#88', service: 'billing', seq: 88, deployedAt: at(15), issueKeys: ['SAMPLE-7'], migrations: [], config: [], dependsOn: [{ deploymentId: 'checkout#1432', reason: 'reads legacy_ref_v2' }] },
  ];
}

export const DEV_ENGINE_STUB = { validateDeployment, validateLedger, assess, undoHorizon, sampleLedger, classifyMigration, sha256Hex, canonicalJson, isStub: true };
