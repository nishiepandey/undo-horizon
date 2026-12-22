// emitted as plain text nodes (no marks, no links), so it cannot inject ADF structure.
import type { Assessment, Reason, UndoPath, Verdict } from '../engine/types';

export type AdfMark = { type: 'strong' | 'em' | 'code' };
export type AdfInline = { type: 'text'; text: string; marks?: AdfMark[] } | { type: 'hardBreak' };
export interface AdfParagraph {
  type: 'paragraph';
  content: AdfInline[];
}
export type AdfBlock =
  | AdfParagraph
  | { type: 'bulletList'; content: { type: 'listItem'; content: AdfParagraph[] }[] }
  | { type: 'rule' };
export interface AdfDoc {
  version: 1;
  type: 'doc';
  content: AdfBlock[];
}

export const GLYPH: Record<Verdict, string> = { SAFE: '✓', PARTIAL: '◐', UNKNOWN: '?', UNSAFE: '✕' };
const MAX_REASONS = 10;
const MAX_TEXT = 500;

/** Removes control characters (keeps \n), normalises whitespace runs inside lines. */
export function cleanText(s: string): string {
  return String(s)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/[ \t]+/g, ' ');
}

function text(s: string, ...marks: AdfMark['type'][]): AdfInline | null {
  const t = cleanText(s).replace(/\n/g, ' ').slice(0, MAX_TEXT);
  if (t.trim().length === 0) return null; // ADF rejects empty text nodes
  return marks.length ? { type: 'text', text: t, marks: marks.map((type) => ({ type })) } : { type: 'text', text: t };
}

export function para(...parts: (AdfInline | null | string)[]): AdfParagraph {
  const content = parts.map((p) => (typeof p === 'string' ? text(p) : p)).filter((p): p is AdfInline => p !== null);
  return { type: 'paragraph', content: content.length ? content : [{ type: 'text', text: '-' }] };
}

function bullets(items: AdfParagraph[]): AdfBlock | null {
  if (items.length === 0) return null;
  return { type: 'bulletList', content: items.map((p) => ({ type: 'listItem', content: [p] })) };
}

export function doc(...blocks: (AdfBlock | null)[]): AdfDoc {
  return { version: 1, type: 'doc', content: blocks.filter((b): b is AdfBlock => b !== null) };
}

/** Multi-line plain text → one paragraph with hardBreaks. */
function multiline(label: string, body: string): AdfParagraph {
  const lines = cleanText(body)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 40);
  const content: AdfInline[] = [];
  const head = text(label, 'strong');
  if (head) content.push(head);
  lines.forEach((line, i) => {
    if (i > 0) content.push({ type: 'hardBreak' });
    const node = text(i === 0 ? ` ${line}` : line);
    if (node) content.push(node);
  });
  return para(...content);
}

export function choiceLabel(a: Assessment, path: UndoPath): string {
  const svc = a.request.service;
  switch (path.kind) {
    case 'rollback':
      return `Roll back ${svc} to ${path.targetDeploymentId ?? a.targetDeploymentId ?? 'the previous deploy'}`;
    case 'partial-rollback':
      return `Partial rollback: return ${svc} to ${path.targetDeploymentId ?? 'a later deploy'}`;
    case 'flag-off': {
      const flags = path.steps.filter((s) => s.action === 'flag-off' && s.flagKey).map((s) => s.flagKey as string);
      return `Turn off ${flags.length ? flags.join(', ') : 'the guarding flag'} and keep ${a.request.undoDeploymentId}`;
    }
    case 'fix-forward':
      return `Fix forward (keep ${a.request.undoDeploymentId} running)`;
  }
}

const SEVERITY_LABEL: Record<Reason['severity'], string> = { block: 'Blocks', unknown: 'Unknown', info: 'Note' };

function reasonLine(r: Reason): AdfParagraph {
  return para(
    text(`${SEVERITY_LABEL[r.severity]}: `, 'strong'),
    text(r.title),
    r.issueKey ? text(` (${r.issueKey})`) : null,
    r.mitigableByFlag ? text(` — can be avoided by turning off flag ${r.mitigableByFlag}`, 'em') : null,
  );
}

export interface DecisionCommentInput {
  assessment: Assessment;
  path: UndoPath;
  note: string;
  source: 'ledger' | 'sample';
}

export function buildDecisionAdf(input: DecisionCommentInput): AdfDoc {
  const { assessment: a, path, note, source } = input;
  const reasons = a.reasons.slice(0, MAX_REASONS).map(reasonLine);
  if (a.reasons.length > MAX_REASONS) reasons.push(para(`…and ${a.reasons.length - MAX_REASONS} more in Undo Horizon.`));
  return doc(
    para(text('Undo Horizon rollback decision: ', 'strong'), text(choiceLabel(a, path))),
    source === 'sample' ? para(text('Based on the Undo Horizon SAMPLE ledger, not real deploys.', 'strong')) : null,
    para(
      text(`Full rollback of ${a.request.undoDeploymentId}`),
      text(a.targetDeploymentId ? ` to ${a.targetDeploymentId}` : ' (no earlier deploy to return to)'),
      text(': '),
      text(`${a.verdict} ${GLYPH[a.verdict]}`, 'strong'),
    ),
    reasons.length ? para(text('Reasons', 'strong')) : null,
    bullets(reasons),
    para(text('Chosen path: ', 'strong'), text(`${path.kind} (${path.verdict} ${GLYPH[path.verdict]}). `), text(path.why)),
    bullets(path.steps.slice(0, 20).map((s) => para(s.text))),
    note.trim() ? multiline('Note:', note) : null,
    { type: 'rule' },
    para(text('Assumptions: ', 'em'), text(a.assumptions.length ? a.assumptions.join(' ') : 'none declared.')),
    para(text('Limits: ', 'em'), text(a.limitations.join(' '))),
    para(text('Verdict digest '), text(a.digest.slice(0, 12), 'code'), text(` · engine ${a.engineVersion}`)),
  );
}

/** Plain-text rendering for the preview pane (also the accessible text equivalent). */
export function adfToText(d: AdfDoc): string {
  const inline = (c: AdfInline[]) => c.map((n) => (n.type === 'text' ? n.text : '\n')).join('');
  const lines: string[] = [];
  for (const b of d.content) {
    if (b.type === 'paragraph') lines.push(inline(b.content));
    else if (b.type === 'bulletList') for (const li of b.content) for (const p of li.content) lines.push(`• ${inline(p.content)}`);
    else lines.push('—');
  }
  return lines.join('\n');
}
