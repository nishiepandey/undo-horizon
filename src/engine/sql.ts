// Migration classifier (rule R1). Splits a migration file into statements and classifies each by shape.
//
// Lexing honours '...' (with '' and, for E'...' / MySQL, backslash escapes), "..." and `...` identifiers,
// $$ / $tag$ bodies, -- and # line comments and /* */ block comments (nested in Postgres, flat in MySQL,
// /*! ... */ executed by MySQL). Every file is lexed twice, once with Postgres rules and once with MySQL
// rules. If the two disagree about where statements are, the file is ambiguous and gets an `unknown`
// finding, plus every finding from either reading, so a quoting trick can never hide a statement.

import type { MigrationClass, MigrationFile } from './types';

export interface StatementFinding {
  /** Migration file path, as given. */
  path: string;
  /** 1-based line of the statement's first token (or of the problem, for file-level findings). */
  line: number;
  /** <= 160 chars of the statement, comments removed, whitespace collapsed. */
  excerpt: string;
  migrationClass: MigrationClass;
  /** Plain-English verb phrase, e.g. "drops column orders.legacy_ref". */
  action: string;
  /** Main object affected, e.g. "orders.legacy_ref", when known. */
  object?: string;
  /** One sentence on why this matters for a rollback. */
  reason: string;
  /** How a rollback title should end; used by assess(). */
  tail: FindingTail;
  /** Line of the `-- undo-horizon: expand-only` (or `-- backstep: expand-only`) note that downgraded this statement to expand. */
  annotationLine?: number;
  /** True for findings about the file itself (not SQL, unclosed quote, ambiguous quoting). */
  fileLevel?: boolean;
}

/**
 * How a rollback reason title ends (assess() fills in the target):
 * expects: "<target> still expects <object> as it was"; data: "<target> still uses it, and redeploying cannot bring
 * the data back"; rows: "redeploying <target> cannot bring the rows back"; writes: "<target> may write rows the
 * database now rejects"; not-recreated: "redeploying <target> does not recreate it"; tolerate: "confirm <target>
 * can read the changed rows"; check: "check by hand that <target> still works with it"; none: expand.
 */
export type FindingTail = 'expects' | 'data' | 'rows' | 'writes' | 'not-recreated' | 'tolerate' | 'check' | 'none';

/** Objects created by expand statements earlier in the rollback window (normalised names). */
export interface WindowContext {
  createdTables: Set<string>;
  /** `${table}\u0000${column}` */
  addedColumns: Set<string>;
}

export function newWindowContext(): WindowContext {
  return { createdTables: new Set(), addedColumns: new Set() };
}

const CLASS_RANK: Record<MigrationClass, number> = { expand: 0, rewrite: 1, unknown: 2, contract: 3, destroy: 4 };
const EXCERPT_MAX = 160;
const ANNOTATION_RE = /^--\s*(?:undo-horizon|backstep):\s*expand-only\s*$/i;
const NON_SQL_ANNOTATION_RE = /^(?:--|#|\/\/)\s*(?:undo-horizon|backstep):\s*expand-only\s*$/i;

// ---------------------------------------------------------------------------------------------
// Lexer

type Mode = 'pg' | 'mysql';
type TokKind = 'word' | 'qident' | 'string' | 'number' | 'punct' | 'comment';

interface Tok {
  kind: TokKind;
  /** Raw source text. */
  text: string;
  /** Unquoted value for qident; upper-case text for word; raw otherwise. */
  value: string;
  start: number;
  end: number;
}

interface LexResult {
  toks: Tok[];
  error?: { offset: number; what: string };
}

const isSpace = (c: string | undefined): boolean => c !== undefined && /\s/.test(c);
const isIdentStart = (c: string | undefined): boolean => c !== undefined && /[A-Za-z_\u0080-\uffff]/.test(c);
const isIdentPart = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9_$\u0080-\uffff]/.test(c);
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';

/** Index just past the closing quote, or -1 if unterminated. */
function scanQuoted(src: string, i: number, q: string, backslash: boolean): number {
  let j = i + 1;
  while (j < src.length) {
    const ch = src[j];
    if (backslash && ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === q) {
      if (src[j + 1] === q) {
        j += 2;
        continue;
      }
      return j + 1;
    }
    j++;
  }
  return -1;
}

function lex(src: string, mode: Mode): LexResult {
  const toks: Tok[] = [];
  const n = src.length;
  let i = 0;
  let inExec = false; // inside MySQL /*! ... */
  const push = (kind: TokKind, start: number, end: number, value?: string): void => {
    const text = src.slice(start, end);
    toks.push({ kind, text, value: value ?? (kind === 'word' ? text.toUpperCase() : text), start, end });
  };
  while (i < n) {
    const c = src[i]!;
    const c2 = src[i + 1];
    if (isSpace(c)) {
      i++;
      continue;
    }
    if (inExec && c === '*' && c2 === '/') {
      inExec = false;
      i += 2;
      continue;
    }
    // line comments
    if (
      (c === '-' && c2 === '-' && (mode === 'pg' || i + 2 >= n || /[\s\u0000-\u001f]/.test(src[i + 2]!))) ||
      (c === '#' && mode === 'mysql')
    ) {
      // Postgres ends a -- comment at \n OR \r; ending at either keeps a lone \r from hiding a statement.
      let end = i;
      while (end < n && src[end] !== '\n' && src[end] !== '\r') end++;
      push('comment', i, end);
      i = end;
      continue;
    }
    // block comments
    if (c === '/' && c2 === '*') {
      if (mode === 'mysql') {
        if (src[i + 2] === '!') {
          let j = i + 3;
          while (isDigit(src[j])) j++;
          inExec = true;
          i = j;
          continue;
        }
        const close = src.indexOf('*/', i + 2);
        if (close < 0) return { toks, error: { offset: i, what: 'comment' } };
        push('comment', i, close + 2);
        i = close + 2;
        continue;
      }
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (src[j] === '/' && src[j + 1] === '*') {
          depth++;
          j += 2;
        } else if (src[j] === '*' && src[j + 1] === '/') {
          depth--;
          j += 2;
        } else {
          j++;
        }
      }
      if (depth > 0) return { toks, error: { offset: i, what: 'comment' } };
      push('comment', i, j);
      i = j;
      continue;
    }
    // Postgres E'...' escape strings
    if (mode === 'pg' && (c === 'e' || c === 'E') && c2 === "'" && !(i > 0 && isIdentPart(src[i - 1]))) {
      const end = scanQuoted(src, i + 1, "'", true);
      if (end < 0) return { toks, error: { offset: i, what: 'quote' } };
      push('string', i, end);
      i = end;
      continue;
    }
    if (c === "'") {
      const end = scanQuoted(src, i, "'", mode === 'mysql');
      if (end < 0) return { toks, error: { offset: i, what: 'quote' } };
      push('string', i, end);
      i = end;
      continue;
    }
    if (c === '"' || c === '`') {
      const end = scanQuoted(src, i, c, c === '"' && mode === 'mysql');
      if (end < 0) return { toks, error: { offset: i, what: 'quote' } };
      const inner = src.slice(i + 1, end - 1).split(c + c).join(c);
      push('qident', i, end, inner);
      i = end;
      continue;
    }
    if (c === '$' && mode === 'pg' && !(i > 0 && isIdentPart(src[i - 1]))) {
      const m = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/.exec(src.slice(i, i + 130));
      if (m) {
        const tag = m[0];
        const close = src.indexOf(tag, i + tag.length);
        if (close < 0) return { toks, error: { offset: i, what: 'dollar' } };
        push('string', i, close + tag.length);
        i = close + tag.length;
        continue;
      }
    }
    if (isIdentStart(c) || (mode === 'mysql' && c === '$')) {
      let j = i + 1;
      while (j < n && isIdentPart(src[j])) j++;
      push('word', i, j);
      i = j;
      continue;
    }
    if (isDigit(c) || (c === '.' && isDigit(c2))) {
      let j = i + 1;
      while (j < n && /[0-9A-Za-z_.]/.test(src[j]!)) j++;
      push('number', i, j);
      i = j;
      continue;
    }
    push('punct', i, i + 1);
    i++;
  }
  if (inExec) return { toks, error: { offset: n, what: 'comment' } };
  return { toks };
}

// ---------------------------------------------------------------------------------------------
// Statement splitting

interface Statement {
  toks: Tok[];
  line: number;
  terminated: boolean;
  /** Full normalised text (untruncated), used to compare the two lexer readings. */
  text: string;
  annotationLine?: number;
}

interface SplitResult {
  statements: Statement[];
  /** The reading contains a $$ / $tag$ body (Postgres-only syntax). */
  dollar: boolean;
  error?: { line: number; offset: number; what: string };
}

function lineIndex(src: string): (offset: number) => number {
  const starts: number[] = [0];
  // \n, \r\n and a lone \r each end a line.
  for (let i = 0; i < src.length; i++) {
    if (src[i] === '\n' || (src[i] === '\r' && src[i + 1] !== '\n')) starts.push(i + 1);
  }
  return (offset: number): number => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

function renderText(src: string, toks: Tok[]): string {
  let s = '';
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k]!;
    if (k > 0 && t.start > toks[k - 1]!.end) s += ' ';
    s += t.text;
  }
  return s.replace(/\s+/g, ' ').trim();
}

function truncate(s: string): string {
  return s.length <= EXCERPT_MAX ? s : s.slice(0, EXCERPT_MAX - 1) + '…';
}

function split(src: string, mode: Mode): SplitResult {
  const { toks, error } = lex(src, mode);
  const dollar = toks.some((t) => t.kind === 'string' && t.text.startsWith('$'));
  const lineOf = lineIndex(src);
  const statements: Statement[] = [];
  let cur: Tok[] = [];
  let prev: Tok | undefined;
  let annotationBefore: number | undefined;
  const onlySpaceBefore = (t: Tok): boolean => {
    const ls = src.lastIndexOf('\n', t.start - 1) + 1;
    return src.slice(ls, t.start).trim() === '';
  };
  const finish = (semi?: Tok): void => {
    if (cur.length > 0) {
      const line = lineOf(cur[0]!.start);
      const all = semi ? [...cur, semi] : cur;
      const st: Statement = { toks: cur, line, terminated: semi !== undefined, text: renderText(src, all) };
      if (annotationBefore !== undefined && annotationBefore === line - 1) st.annotationLine = annotationBefore;
      statements.push(st);
    }
    cur = [];
  };
  for (const t of toks) {
    if (t.kind === 'comment') {
      prev = t;
      continue;
    }
    if (cur.length === 0) {
      // first token of a statement: annotation applies only if the token right before it is the note
      annotationBefore =
        prev && prev.kind === 'comment' && ANNOTATION_RE.test(prev.text.trim()) && onlySpaceBefore(prev)
          ? lineOf(prev.start)
          : undefined;
    }
    if (t.kind === 'punct' && t.text === ';') {
      finish(t);
    } else {
      cur.push(t);
    }
    prev = t;
  }
  if (error) {
    // the statement in progress is incomplete: it is reported through the error, not classified
    return { statements, dollar, error: { line: lineOf(error.offset), offset: error.offset, what: error.what } };
  }
  finish();
  return { statements, dollar };
}

// ---------------------------------------------------------------------------------------------
// Classification helpers

interface Cls {
  cls: MigrationClass;
  action: string;
  object?: string;
  reason: string;
  tail: FindingTail;
}

const U = (t: Tok | undefined): string => (t && t.kind === 'word' ? t.value : '');
const isP = (t: Tok | undefined, p: string): boolean => !!t && t.kind === 'punct' && t.text === p;
const isIdent = (t: Tok | undefined): boolean => !!t && (t.kind === 'word' || t.kind === 'qident');
const identValue = (t: Tok): string => (t.kind === 'word' ? t.text.toLowerCase() : t.value);

function readName(toks: Tok[], i: number): { name: string; next: number } | null {
  const t = toks[i];
  if (!t || !isIdent(t)) return null;
  let name = identValue(t);
  let j = i + 1;
  while (isP(toks[j], '.') && isIdent(toks[j + 1])) {
    name += '.' + identValue(toks[j + 1]!);
    j += 2;
  }
  return { name, next: j };
}

/** Skip a sequence of keywords if present, e.g. skip(toks, i, 'IF', 'EXISTS'). */
function skipWords(toks: Tok[], i: number, ...words: string[]): number {
  for (let k = 0; k < words.length; k++) if (U(toks[i + k]) !== words[k]) return i;
  return i + words.length;
}

function splitTopLevel(toks: Tok[]): Tok[][] {
  const parts: Tok[][] = [];
  let cur: Tok[] = [];
  let depth = 0;
  for (const t of toks) {
    if (isP(t, '(') || isP(t, '[')) depth++;
    else if (isP(t, ')') || isP(t, ']')) depth = Math.max(0, depth - 1);
    if (depth === 0 && isP(t, ',')) {
      parts.push(cur);
      cur = [];
    } else {
      cur.push(t);
    }
  }
  parts.push(cur);
  return parts.filter((p) => p.length > 0);
}

/** Upper-case words at parenthesis depth 0. */
function topWords(toks: Tok[]): string[] {
  const out: string[] = [];
  let depth = 0;
  for (const t of toks) {
    if (isP(t, '(')) depth++;
    else if (isP(t, ')')) depth = Math.max(0, depth - 1);
    else if (depth === 0 && t.kind === 'word') out.push(t.value);
  }
  return out;
}

const hasSeq = (ws: string[], a: string, b: string): boolean => ws.some((w, k) => w === a && ws[k + 1] === b);
const colKey = (table: string, col: string): string => `${table}\u0000${col}`;
const worst = (a: Cls, b: Cls): Cls => (CLASS_RANK[b.cls] > CLASS_RANK[a.cls] ? b : a);

const expand = (action: string, object?: string): Cls => ({
  cls: 'expand',
  action,
  ...(object !== undefined ? { object } : {}),
  reason: 'Additive change; older code ignores it.',
  tail: 'none',
});
const unknown = (action: string, reason: string, object?: string): Cls => ({
  cls: 'unknown',
  action,
  ...(object !== undefined ? { object } : {}),
  reason,
  tail: 'check',
});

const PROCEDURAL = 'Procedural or dynamic SQL; Undo Horizon cannot see what it changes.';

// ---------------------------------------------------------------------------------------------
// Per-statement classification

function classifyStatement(toks: Tok[], ctx: WindowContext): Cls {
  const w0 = U(toks[0]);
  switch (w0) {
    case 'BEGIN':
    case 'COMMIT':
    case 'END':
    case 'ROLLBACK':
    case 'START':
    case 'SAVEPOINT':
    case 'RELEASE':
    case 'ABORT':
      if (toks.length <= 6 && toks.every((t) => t.kind === 'word')) return expand('controls the transaction');
      return unknown('starts a procedural block', PROCEDURAL);
    case 'SET':
    case 'RESET': {
      const ws = toks.filter((t) => t.kind === 'word').map((t) => t.value);
      if (ws.some((w) => w === 'GLOBAL' || w === 'PERSIST' || w === 'PERSIST_ONLY')) {
        return unknown('changes a server-wide setting', 'Server settings outlive the deploy.');
      }
      return expand('sets a session option');
    }
    case 'CREATE':
      return classifyCreate(toks, ctx);
    case 'ALTER':
      return classifyAlter(toks, ctx);
    case 'DROP':
      return classifyDrop(toks, ctx);
    case 'RENAME': {
      if (U(toks[1]) === 'TABLE') {
        const a = readName(toks, 2);
        const b = a && U(toks[a.next]) === 'TO' ? readName(toks, a.next + 1) : null;
        if (a) ctx.createdTables.delete(a.name);
        return {
          cls: 'contract',
          action: `renames table ${a?.name ?? '?'}${b ? ` to ${b.name}` : ''}`,
          object: a?.name ?? 'the table',
          reason: 'Redeploying older code does not undo a rename; it still looks for the old name.',
          tail: 'expects',
        };
      }
      return unknown('renames something other than a table', 'Not a recognised schema change.');
    }
    case 'TRUNCATE': {
      let i = skipWords(toks, 1, 'TABLE');
      i = skipWords(toks, i, 'ONLY');
      const n = readName(toks, i);
      return {
        cls: 'destroy',
        action: `empties table ${n?.name ?? '?'}`,
        object: n?.name ?? 'the table',
        reason: 'Removed rows do not come back when older code is redeployed.',
        tail: 'rows',
      };
    }
    case 'DELETE': {
      const words = toks.map(U);
      const from = words.indexOf('FROM');
      const n = from >= 0 ? readName(toks, skipWords(toks, from + 1, 'ONLY')) : null;
      const all = !topWords(toks).includes('WHERE');
      return {
        cls: 'destroy',
        action: `deletes ${all ? 'every row' : 'rows'} from ${n?.name ?? 'a table'}`,
        object: n?.name ?? 'the table',
        reason: 'Deleted rows do not come back when older code is redeployed.',
        tail: 'rows',
      };
    }
    case 'UPDATE':
      return classifyUpdate(toks, ctx);
    case 'INSERT':
    case 'REPLACE': {
      let i = 1;
      while (['LOW_PRIORITY', 'DELAYED', 'HIGH_PRIORITY', 'IGNORE', 'INTO'].includes(U(toks[i]))) i++;
      const n = readName(toks, i);
      if (n && ctx.createdTables.has(n.name)) return expand(`fills new table ${n.name}`, n.name);
      return {
        cls: 'unknown',
        action: `${w0 === 'REPLACE' ? 'replaces' : 'adds'} rows in ${n?.name ?? 'a table'}`,
        object: n?.name ?? 'the table',
        reason: 'Data written by a migration stays after a rollback.',
        tail: 'tolerate',
      };
    }
    case 'MERGE':
    case 'WITH': {
      const words = toks.map(U);
      if (words.includes('DELETE')) {
        return {
          cls: 'destroy',
          action: 'deletes rows inside a combined statement',
          reason: 'Deleted rows do not come back when older code is redeployed.',
          tail: 'rows',
        };
      }
      if (words.includes('UPDATE') || w0 === 'MERGE') {
        return {
          cls: 'rewrite',
          action: 'rewrites rows inside a combined statement',
          reason: 'Rows were changed in place; older code reads the new values.',
          tail: 'tolerate',
        };
      }
      return unknown('runs a query with possible side effects', 'Undo Horizon cannot tell what this query changes.');
    }
    case 'COMMENT':
      if (U(toks[1]) === 'ON') return expand('adds a comment');
      break;
    case 'GRANT':
      return expand('grants a permission');
    case 'CALL':
    case 'DO':
    case 'EXECUTE':
    case 'EXEC':
    case 'PREPARE':
      return unknown('runs procedural or dynamic SQL', PROCEDURAL);
    default:
      break;
  }
  const head = toks
    .slice(0, 3)
    .map((t) => t.text)
    .join(' ');
  return unknown(`runs "${head.length > 40 ? head.slice(0, 40) + '…' : head}"`, 'Undo Horizon does not recognise this statement.');
}

const CREATE_TYPES = new Set([
  'TABLE',
  'INDEX',
  'VIEW',
  'SCHEMA',
  'DATABASE',
  'SEQUENCE',
  'EXTENSION',
  'TYPE',
  'DOMAIN',
  'COLLATION',
  'FUNCTION',
  'PROCEDURE',
  'TRIGGER',
  'RULE',
  'POLICY',
  'EVENT',
  'AGGREGATE',
  'ROLE',
  'USER',
]);

function classifyCreate(toks: Tok[], ctx: WindowContext): Cls {
  let orReplace = false;
  let unique = false;
  let i = 1;
  for (; i < Math.min(toks.length, 20); i++) {
    const w = U(toks[i]);
    if (w === 'OR' && U(toks[i + 1]) === 'REPLACE') orReplace = true;
    if (w === 'UNIQUE') unique = true;
    if (CREATE_TYPES.has(w)) break;
  }
  const type = U(toks[i]);
  let j = skipWords(toks, i + 1, 'IF', 'NOT', 'EXISTS');
  switch (type) {
    case 'TABLE': {
      const n = readName(toks, j);
      const name = n?.name ?? '?';
      if (orReplace) {
        const fresh = ctx.createdTables.has(name);
        return {
          cls: fresh ? 'contract' : 'destroy',
          action: `replaces table ${name}, discarding its rows`,
          object: name,
          reason: 'Replaced tables and their rows do not come back when older code is redeployed.',
          tail: fresh ? 'not-recreated' : 'rows',
        };
      }
      // With IF NOT EXISTS the table may already have existed (with rows), so it is not "new in the window".
      const ifNotExists = j > i + 1;
      if (n && !ifNotExists) ctx.createdTables.add(n.name);
      return expand(`creates table ${name}`, name);
    }
    case 'INDEX': {
      const words = toks.map(U);
      const on = words.indexOf('ON', i);
      const t = on >= 0 ? readName(toks, skipWords(toks, on + 1, 'ONLY')) : null;
      const table = t?.name ?? '?';
      if (unique) {
        return {
          cls: 'contract',
          action: `adds a uniqueness rule on ${table}`,
          object: table,
          reason: 'Older code may write duplicate rows that the new unique index rejects.',
          tail: 'writes',
        };
      }
      return expand(`creates an index on ${table}`, table);
    }
    case 'VIEW': {
      const n = readName(toks, j);
      const name = n?.name ?? '?';
      if (orReplace) {
        return unknown(`replaces view ${name}`, 'A replaced view may no longer return what older code queries.', name);
      }
      return expand(`creates view ${name}`, name);
    }
    case 'SCHEMA':
    case 'DATABASE':
    case 'SEQUENCE':
    case 'EXTENSION':
    case 'DOMAIN':
    case 'COLLATION':
    case 'TYPE': {
      j = skipWords(toks, j, 'IF', 'NOT', 'EXISTS');
      const n = readName(toks, j);
      if (orReplace) return unknown(`replaces ${type.toLowerCase()} ${n?.name ?? '?'}`, 'Replacing an existing object can change what older code sees.');
      return expand(`creates ${type.toLowerCase()} ${n?.name ?? '?'}`, n?.name);
    }
    default:
      return unknown(
        `creates a ${type ? type.toLowerCase() : 'database object'}`,
        type === 'FUNCTION' || type === 'PROCEDURE' || type === 'TRIGGER' || type === 'RULE' || type === 'EVENT'
          ? 'Stored procedures, triggers and rules are not analysed.'
          : 'Undo Horizon does not recognise this kind of object.',
      );
  }
}

function classifyDrop(toks: Tok[], ctx: WindowContext): Cls {
  let i = 1;
  let type = U(toks[i]);
  if (type === 'MATERIALIZED' || type === 'TEMPORARY') {
    i++;
    type = U(toks[i]);
  }
  i = skipWords(toks, i + 1, 'CONCURRENTLY');
  i = skipWords(toks, i, 'IF', 'EXISTS');
  const names: string[] = [];
  for (const part of splitTopLevel(toks.slice(i))) {
    const n = readName(part, 0);
    if (n) names.push(n.name);
  }
  const first = names[0] ?? '?';
  switch (type) {
    case 'TABLE': {
      let out: Cls | undefined;
      for (const name of names.length ? names : ['?']) {
        const fresh = ctx.createdTables.has(name);
        ctx.createdTables.delete(name);
        const c: Cls = fresh
          ? {
              cls: 'contract',
              action: `drops table ${name}`,
              object: name,
              reason: 'The table was created earlier in this rollback window; redeploying older code does not recreate it.',
              tail: 'not-recreated',
            }
          : {
              cls: 'destroy',
              action: `drops table ${name}`,
              object: name,
              reason: 'Redeploying older code does not bring back a dropped table or its rows.',
              tail: 'data',
            };
        out = out ? worst(out, c) : c;
      }
      return out!;
    }
    case 'VIEW':
      return {
        cls: 'contract',
        action: `drops view ${first}`,
        object: first,
        reason: 'Older code may still query the view.',
        tail: 'expects',
      };
    case 'SCHEMA':
    case 'DATABASE':
      return {
        cls: 'destroy',
        action: `drops ${type.toLowerCase()} ${first}`,
        object: first,
        reason: 'Everything inside it is gone; redeploying older code cannot bring it back.',
        tail: 'data',
      };
    case 'INDEX':
      return unknown(`drops index ${first}`, 'Older code may rely on it for uniqueness or speed.', first);
    default:
      return unknown(`drops a ${type ? type.toLowerCase() : 'database object'} ${first}`, 'Older code may still use it.', first);
  }
}

function classifyAlter(toks: Tok[], ctx: WindowContext): Cls {
  let i = 1;
  while (['ONLINE', 'OFFLINE', 'IGNORE'].includes(U(toks[i]))) i++;
  if (U(toks[i]) !== 'TABLE') {
    return unknown(`alters a ${U(toks[i]).toLowerCase() || 'database object'}`, 'Undo Horizon only analyses ALTER TABLE.');
  }
  i = skipWords(toks, i + 1, 'IF', 'EXISTS');
  i = skipWords(toks, i, 'ONLY');
  const n = readName(toks, i);
  if (!n) return unknown('alters a table', 'Could not read the table name.');
  const table = n.name;
  let j = n.next;
  if (isP(toks[j], '*')) j++;
  const actions = splitTopLevel(toks.slice(j));
  if (actions.length === 0) return unknown(`alters table ${table}`, 'No change found in the statement.');
  let out: Cls | undefined;
  for (const a of actions) {
    const c = classifyAlterAction(a, table, ctx);
    out = out ? worst(out, c) : c;
  }
  return out!;
}

function classifyColumnDef(def: Tok[], table: string, ctx: WindowContext, track = true): Cls {
  const n = readName(def, 0);
  const col = n ? n.name.split('.').pop()! : '?';
  const obj = `${table}.${col}`;
  const ws = topWords(def.slice(1));
  const hasDefault = ws.includes('DEFAULT');
  const autoValue = ws.some((w) =>
    ['AUTO_INCREMENT', 'IDENTITY', 'GENERATED', 'SERIAL', 'BIGSERIAL', 'SMALLSERIAL', 'SERIAL2', 'SERIAL4', 'SERIAL8'].includes(w),
  );
  if (ws.includes('PRIMARY') || ws.includes('CHECK')) {
    return {
      cls: 'contract',
      action: `adds column ${obj} with a constraint`,
      object: obj,
      reason: 'Older code may write rows that the new constraint rejects.',
      tail: 'writes',
    };
  }
  if (hasSeq(ws, 'NOT', 'NULL') && !hasDefault && !autoValue) {
    return {
      cls: 'contract',
      action: `adds required column ${obj} with no default`,
      object: obj,
      reason: 'Older code inserts rows without this column, and the database will reject them.',
      tail: 'writes',
    };
  }
  if (track) ctx.addedColumns.add(colKey(table, col));
  return expand(`adds column ${obj}`, obj);
}

function classifyAlterAction(a: Tok[], table: string, ctx: WindowContext): Cls {
  const w0 = U(a[0]);
  const w1 = U(a[1]);
  switch (w0) {
    case 'ADD': {
      let j = 1;
      const colKw = w1 === 'COLUMN';
      if (colKw) j++;
      if (!colKw) {
        if (['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'FOREIGN', 'CHECK', 'EXCLUDE'].includes(w1)) {
          const kind = w1 === 'CONSTRAINT' ? U(a[3]) || 'CONSTRAINT' : w1;
          const KIND_WORDS: Record<string, string> = {
            PRIMARY: 'primary key',
            UNIQUE: 'uniqueness',
            FOREIGN: 'foreign key',
            CHECK: 'check',
            EXCLUDE: 'exclusion',
          };
          return {
            cls: 'contract',
            action: `adds a ${KIND_WORDS[kind] ?? 'constraint'} rule on ${table}`,
            object: table,
            reason: 'Older code may write rows that the new rule rejects.',
            tail: 'writes',
          };
        }
        if (['INDEX', 'KEY', 'FULLTEXT', 'SPATIAL'].includes(w1)) return expand(`adds an index on ${table}`, table);
        if (w1 === 'PARTITION') return unknown(`adds a partition to ${table}`, 'Partition changes are not analysed.', table);
      }
      const jBefore = j;
      j = skipWords(a, j, 'IF', 'NOT', 'EXISTS');
      const track = j === jBefore; // IF NOT EXISTS: the column may predate the window
      if (isP(a[j], '(')) {
        // MySQL: ADD [COLUMN] (a INT, b INT)
        let depth = 0;
        let end = j;
        for (; end < a.length; end++) {
          if (isP(a[end], '(')) depth++;
          else if (isP(a[end], ')') && --depth === 0) break;
        }
        let out: Cls | undefined;
        for (const def of splitTopLevel(a.slice(j + 1, end))) {
          const c = classifyColumnDef(def, table, ctx, track);
          out = out ? worst(out, c) : c;
        }
        return out ?? unknown(`adds columns to ${table}`, 'Could not read the column list.', table);
      }
      return classifyColumnDef(a.slice(j), table, ctx, track);
    }
    case 'DROP': {
      let j = 1;
      if (['CONSTRAINT', 'INDEX', 'KEY', 'PRIMARY', 'FOREIGN', 'CHECK'].includes(w1)) {
        return unknown(`drops a ${w1.toLowerCase()} on ${table}`, 'Older code may rely on the rule or index being there.', table);
      }
      if (w1 === 'PARTITION') {
        return {
          cls: 'destroy',
          action: `drops a partition of ${table}`,
          object: table,
          reason: 'Rows in a dropped partition do not come back when older code is redeployed.',
          tail: 'rows',
        };
      }
      if (w1 === 'COLUMN') j++;
      j = skipWords(a, j, 'IF', 'EXISTS');
      const n = readName(a, j);
      const col = n ? n.name.split('.').pop()! : '?';
      const obj = `${table}.${col}`;
      const key = colKey(table, col);
      const fresh = ctx.addedColumns.has(key) || ctx.createdTables.has(table);
      ctx.addedColumns.delete(key);
      if (fresh) {
        return {
          cls: 'contract',
          action: `drops column ${obj}`,
          object: obj,
          reason: 'The column was added earlier in this rollback window; redeploying older code does not recreate it.',
          tail: 'not-recreated',
        };
      }
      return {
        cls: 'destroy',
        action: `drops column ${obj}`,
        object: obj,
        reason: 'Redeploying older code does not bring back a dropped column or its data.',
        tail: 'data',
      };
    }
    case 'RENAME': {
      if (w1 === 'CONSTRAINT' || w1 === 'INDEX' || w1 === 'KEY') {
        return unknown(`renames a ${w1.toLowerCase()} on ${table}`, 'Older code may refer to the old name.', table);
      }
      const rename = (action: string, object: string): Cls => ({
        cls: 'contract',
        action,
        object,
        reason: 'Redeploying older code does not undo a rename; it still looks for the old name.',
        tail: 'expects',
      });
      if (w1 === 'TO' || w1 === 'AS') {
        const to = readName(a, 2);
        ctx.createdTables.delete(table);
        return rename(`renames table ${table} to ${to?.name ?? '?'}`, table);
      }
      const j = w1 === 'COLUMN' ? 2 : 1;
      const from = readName(a, j);
      const to = from && U(a[from.next]) === 'TO' ? readName(a, from.next + 1) : null;
      const col = from?.name ?? '?';
      ctx.addedColumns.delete(colKey(table, col));
      return rename(`renames column ${table}.${col}${to ? ` to ${to.name}` : ''}`, `${table}.${col}`);
    }
    case 'ALTER': {
      const j = w1 === 'COLUMN' ? 2 : 1;
      const n = readName(a, j);
      const obj = `${table}.${n?.name ?? '?'}`;
      const ws = topWords(a.slice(j + 1));
      if (ws.includes('TYPE')) {
        return {
          cls: 'contract',
          action: `changes the type of ${obj}`,
          object: obj,
          reason: 'Older code may read or write values the new type does not match.',
          tail: 'expects',
        };
      }
      if (hasSeq(ws, 'SET', 'NOT')) {
        return {
          cls: 'contract',
          action: `makes ${obj} required (NOT NULL)`,
          object: obj,
          reason: 'Older code may write rows without it, and the database will reject them.',
          tail: 'writes',
        };
      }
      if (hasSeq(ws, 'DROP', 'NOT')) return unknown(`allows empty values in ${obj}`, 'Older code may not expect NULL here.', obj);
      return unknown(`changes column ${obj}`, 'Not a recognised column change.', obj);
    }
    case 'MODIFY':
    case 'CHANGE': {
      const j = w1 === 'COLUMN' ? 2 : 1;
      const n = readName(a, j);
      const obj = `${table}.${n?.name ?? '?'}`;
      return {
        cls: 'contract',
        action: `${w0 === 'CHANGE' ? 'renames or retypes' : 'redefines'} column ${obj}`,
        object: obj,
        reason: 'Older code may read or write values the new definition does not match.',
        tail: 'expects',
      };
    }
    default:
      return unknown(
        `changes table ${table} (${a
          .slice(0, 3)
          .map((t) => t.text)
          .join(' ')})`,
        'Not a recognised table change.',
        table,
      );
  }
}

function classifyUpdate(toks: Tok[], ctx: WindowContext): Cls {
  let i = 1;
  while (['LOW_PRIORITY', 'IGNORE', 'ONLY'].includes(U(toks[i]))) i++;
  const n = readName(toks, i);
  const table = n?.name ?? '?';
  const rewrite = (cols: string[]): Cls => ({
    cls: 'rewrite',
    action: `rewrites rows in ${table}${cols.length ? ` (${cols.join(', ')})` : ''}`,
    object: table,
    reason: 'Rows were changed in place; older code reads the new values.',
    tail: 'tolerate',
  });
  if (!n) return rewrite([]);
  let j = n.next;
  let alias: string | undefined;
  if (U(toks[j]) === 'AS') j++;
  if (isIdent(toks[j]) && U(toks[j]) !== 'SET') {
    alias = identValue(toks[j]!);
    j++;
  }
  if (U(toks[j]) !== 'SET') return rewrite([]); // multi-table / join form: no exception
  const stop = new Set(['WHERE', 'FROM', 'RETURNING', 'ORDER', 'LIMIT']);
  let end = j + 1;
  let depth = 0;
  for (; end < toks.length; end++) {
    const t = toks[end]!;
    if (isP(t, '(')) depth++;
    else if (isP(t, ')')) depth--;
    else if (depth === 0 && stop.has(U(t))) break;
  }
  const cols: string[] = [];
  let parsed = true;
  for (const asg of splitTopLevel(toks.slice(j + 1, end))) {
    if (isP(asg[0], '(')) {
      for (let k = 1; k < asg.length && !isP(asg[k], ')'); k++) {
        if (isIdent(asg[k])) cols.push(identValue(asg[k]!));
        else if (!isP(asg[k], ',')) parsed = false;
      }
      continue;
    }
    const c = readName(asg, 0);
    if (!c) {
      parsed = false;
      continue;
    }
    const parts = c.name.split('.');
    const col = parts.pop()!;
    const qual = parts.join('.');
    if (qual && qual !== table && qual !== alias && qual !== table.split('.').pop()) parsed = false;
    cols.push(col);
  }
  const unique = [...new Set(cols)];
  if (
    parsed &&
    unique.length > 0 &&
    unique.every((c) => ctx.createdTables.has(table) || ctx.addedColumns.has(colKey(table, c)))
  ) {
    return expand(`backfills new column${unique.length > 1 ? 's' : ''} ${unique.map((c) => `${table}.${c}`).join(', ')}`, table);
  }
  return rewrite(unique);
}

// ---------------------------------------------------------------------------------------------
// File-level analysis

function cloneCtx(ctx: WindowContext): WindowContext {
  return { createdTables: new Set(ctx.createdTables), addedColumns: new Set(ctx.addedColumns) };
}

function classifySplit(path: string, src: string, r: SplitResult, ctx: WindowContext): StatementFinding[] {
  const out: StatementFinding[] = [];
  for (const st of r.statements) {
    const c = classifyStatement(st.toks, ctx);
    const f: StatementFinding = {
      path,
      line: st.line,
      excerpt: truncate(st.text),
      migrationClass: c.cls,
      action: c.action,
      reason: c.reason,
      tail: c.tail,
    };
    if (c.object !== undefined) f.object = c.object;
    if (st.annotationLine !== undefined) {
      if (c.cls === 'unknown' || c.cls === 'rewrite') {
        f.migrationClass = 'expand';
        f.annotationLine = st.annotationLine;
        f.reason = `Declared expand-only by the author on line ${st.annotationLine}.`;
        f.tail = 'none';
      } else if (c.cls === 'contract' || c.cls === 'destroy') {
        f.reason += ' The expand-only note above it does not apply to this kind of change.';
      }
    }
    out.push(f);
  }
  if (r.error) {
    const what = r.error.what === 'comment' ? 'comment' : r.error.what === 'dollar' ? '$$ body' : 'quote';
    out.push({
      path,
      line: r.error.line,
      excerpt: truncate(src.slice(r.error.offset).replace(/\s+/g, ' ').trim()),
      migrationClass: 'unknown',
      action: `opens a ${what} that never closes`,
      reason: 'Nothing from here to the end of the file could be checked.',
      tail: 'check',
      fileLevel: true,
    });
  }
  return out;
}

function signature(r: SplitResult): string[] {
  const s = r.statements.map((st) => `${st.line}\u0001${st.text}`);
  if (r.error) s.push(`error\u0001${r.error.line}\u0001${r.error.what}`);
  return s;
}

/**
 * Classify one migration file with rollback-window context. `ctx` is updated with objects this file
 * creates by expand statements, so later files in the window can tell new objects from old ones.
 */
export function analyzeMigrationFile(file: MigrationFile, ctx: WindowContext): StatementFinding[] {
  const path = file.path;
  if (!/\.sql$/i.test(path)) {
    const firstLine = file.sql.split('\n').find((l) => l.trim() !== '') ?? '';
    const excerpt = truncate(firstLine.trim());
    if (NON_SQL_ANNOTATION_RE.test(file.sql.split('\n')[0]?.trim() ?? '')) {
      return [
        {
          path,
          line: 1,
          excerpt,
          migrationClass: 'expand',
          action: 'is a non-SQL migration declared expand-only',
          reason: 'Declared expand-only by the author on line 1.',
          tail: 'none',
          annotationLine: 1,
          fileLevel: true,
        },
      ];
    }
    return [
      {
        path,
        line: 1,
        excerpt,
        migrationClass: 'unknown',
        action: 'is not a SQL file',
        reason: 'Undo Horizon only reads .sql migrations; code migrations can change anything.',
        tail: 'check',
        fileLevel: true,
      },
    ];
  }
  const src = file.sql;
  const pg = split(src, 'pg');
  const my = split(src, 'mysql');
  const pgCtx = cloneCtx(ctx);
  const findings = classifySplit(path, src, pg, pgCtx);
  const sa = signature(pg);
  const sb = signature(my);
  if (sa.length !== sb.length || sa.some((s, k) => s !== sb[k])) {
    // With $$ bodies the file is almost certainly Postgres, and a MySQL reading of a function body would
    // report statements that never run now; the ambiguity finding alone keeps the verdict off SAFE.
    if (!pg.dollar) {
      const seen = new Set(findings.map((f) => `${f.line}\u0001${f.migrationClass}\u0001${f.excerpt}`));
      for (const f of classifySplit(path, src, my, cloneCtx(ctx))) {
        const k = `${f.line}\u0001${f.migrationClass}\u0001${f.excerpt}`;
        if (!seen.has(k)) {
          seen.add(k);
          findings.push(f);
        }
      }
    }
    let k = 0;
    while (k < sa.length && k < sb.length && sa[k] === sb[k]) k++;
    const lineA = k < pg.statements.length ? pg.statements[k]!.line : (pg.error?.line ?? Infinity);
    const lineB = k < my.statements.length ? my.statements[k]!.line : (my.error?.line ?? Infinity);
    const line = Math.min(lineA, lineB);
    const at = Number.isFinite(line) ? line : 1;
    findings.push({
      path,
      line: at,
      excerpt: truncate((src.split('\n')[at - 1] ?? '').replace(/\s+/g, ' ').trim()),
      migrationClass: 'unknown',
      action: pg.dollar
        ? 'has a $$ body or quoting that Postgres and MySQL split differently'
        : 'uses quotes or comments that Postgres and MySQL read differently',
      reason: 'What runs depends on the database dialect, so this file must be checked by hand.',
      tail: 'check',
      fileLevel: true,
    });
  }
  ctx.createdTables = pgCtx.createdTables;
  ctx.addedColumns = pgCtx.addedColumns;
  findings.sort((x, y) => x.line - y.line);
  return findings;
}

/** Classify every statement of one migration file on its own (no rollback-window context). */
export function classifyMigration(file: MigrationFile): StatementFinding[] {
  return analyzeMigrationFile(file, newWindowContext());
}
