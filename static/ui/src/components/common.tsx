import { useId, useState, type ReactNode } from 'react';
import type { Verdict } from '@engine/types';
import type { ApiError, IssueInfo } from '../api';
import { isSampleKey, VERDICT_META } from '../model';

/** Verdict as glyph + word (never colour alone). `size="lg"` for the card header. */
export function VerdictChip({ verdict, size = 'md', label }: { verdict: Verdict; size?: 'sm' | 'md' | 'lg'; label?: string }) {
  const m = VERDICT_META[verdict];
  return (
    <span className={`uh-verdict uh-verdict--${m.tone} uh-verdict--${size}`} data-verdict={verdict}>
      <span aria-hidden="true" className="uh-verdict__glyph">
        {m.glyph}
      </span>
      <span className="uh-verdict__word">{label ?? m.word}</span>
    </span>
  );
}

export function assigneeName(a: unknown): string | null {
  if (typeof a === 'string') return a || null;
  if (a && typeof a === 'object' && typeof (a as { displayName?: unknown }).displayName === 'string') return (a as { displayName: string }).displayName;
  return null;
}

/** A live Jira issue: key, summary, status, assignee. Hidden issues show nothing about the issue. */
export function IssueChip({ issueKey, info, onOpen }: { issueKey: string; info?: IssueInfo; onOpen?: (key: string) => void }) {
  if (info && 'hidden' in info) {
    return (
      <span className="hs-issue-chip hs-issue-chip--hidden">
        <span aria-hidden="true">⊘ </span>An owner issue you don’t have access to
      </span>
    );
  }
  const sample = (info && 'sample' in info) || isSampleKey(issueKey);
  const live = info && 'summary' in info ? info : null;
  return (
    <span className="hs-issue-chip">
      {onOpen && !sample ? (
        <button type="button" className="hs-link-button hs-issue-chip__key" onClick={() => onOpen(issueKey)}>
          {issueKey}
        </button>
      ) : (
        <span className="hs-issue-chip__key">{issueKey}</span>
      )}
      {sample ? <span className="hs-badge hs-badge--sample">sample</span> : null}
      {live ? (
        <>
          <span className="hs-issue-chip__summary">{live.summary}</span>
          <span className="hs-issue-chip__status">{live.status}</span>
          <span className="hs-issue-chip__owner">{assigneeName(live.assignee) ? `Assignee: ${assigneeName(live.assignee)}` : 'Unassigned'}</span>
        </>
      ) : info && 'unavailable' in info ? (
        <span className="hs-muted">Jira details unavailable right now</span>
      ) : null}
    </span>
  );
}

/** A button that shows/hides a region; keyboard and screen-reader friendly by construction. */
export function Disclosure({ label, children, defaultOpen = false, className }: { label: ReactNode; children: ReactNode; defaultOpen?: boolean; className?: string }) {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  return (
    <div className={`hs-disclosure ${className ?? ''}`}>
      <button type="button" className="hs-link-button" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)}>
        <span aria-hidden="true" className="hs-disclosure__chev">
          {open ? '▾' : '▸'}
        </span>
        {label}
      </button>
      <div id={id} hidden={!open} className="hs-disclosure__body">
        {open ? children : null}
      </div>
    </div>
  );
}

export function Skeleton({ rows = 3, label = 'Loading' }: { rows?: number; label?: string }) {
  return (
    <div className="hs-skeleton" role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="hs-skeleton__row" aria-hidden="true">
          <span className="hs-skeleton__bar hs-skeleton__bar--short" />
          <span className="hs-skeleton__bar" />
          <span className="hs-skeleton__bar hs-skeleton__bar--mid" />
        </div>
      ))}
    </div>
  );
}

export function errorText(error: ApiError): string {
  switch (error.code) {
    case 'FORBIDDEN':
      return error.message || 'You don’t have permission to do that here.';
    case 'NETWORK':
      return 'Couldn’t reach Undo Horizon. Check your connection and try again.';
    case 'NOT_FOUND':
      return 'That item no longer exists. It may have been removed.';
    case 'STALE_REVISION':
      return 'The deploy list changed since you loaded it. Reload, then try again.';
    default:
      return error.message || 'Something went wrong.';
  }
}

export function ErrorState({ error, onRetry, what }: { error: ApiError; onRetry?: () => void; what: string }) {
  return (
    <div className="hs-callout hs-callout--error" role="alert">
      <p className="hs-callout__title">
        <span aria-hidden="true">✕ </span>Couldn’t load {what}.
      </p>
      <p>{errorText(error)}</p>
      {onRetry ? (
        <button type="button" className="hs-button" onClick={onRetry}>
          Try again
        </button>
      ) : null}
    </div>
  );
}

export function Field({ label, hint, error, children, htmlFor }: { label: string; hint?: ReactNode; error?: string; children: ReactNode; htmlFor: string }) {
  return (
    <div className="hs-field">
      <label htmlFor={htmlFor} className="hs-field__label">
        {label}
      </label>
      {hint ? (
        <div className="hs-field__hint" id={`${htmlFor}-hint`}>
          {hint}
        </div>
      ) : null}
      {children}
      {error ? (
        <div className="hs-field__error" id={`${htmlFor}-error`}>
          <span aria-hidden="true">✕ </span>
          {error}
        </div>
      ) : null}
    </div>
  );
}

export function StaleBanner({ from, to, onReload }: { from?: number; to?: number; onReload: () => void }) {
  return (
    <div className="hs-callout hs-callout--warning" role="alert" data-testid="stale-banner">
      <p className="hs-callout__title">
        <span aria-hidden="true">⟳ </span>The deploy list changed{from !== undefined && to !== undefined ? ` (revision ${from} → ${to})` : ''}.
      </p>
      <p>Someone else saved a deploy while you were looking. Reload to see current verdicts; nothing you typed is lost.</p>
      <button type="button" className="hs-button" onClick={onReload}>
        Reload deploys
      </button>
    </div>
  );
}
