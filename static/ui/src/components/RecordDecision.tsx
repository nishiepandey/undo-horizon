import { useId, useRef, useState } from 'react';
import type { ApiError, AssessData, PostDecisionData, PreviewDecisionData, PreviewDecisionInput, Source } from '../api';
import { useHost, useSingleFlight } from '../hooks';
import { newRequestKey, pathTitle } from '../model';
import { errorText, VerdictChip } from './common';

const MAX_NOTE = 1000;

/**
 * request key fixed per preview, so a double click (or a retry after a network error) posts at most one comment.
 */
export function RecordDecision({ issueKey, source, data, onStaleAssessment }: { issueKey: string; source: Source; data: AssessData; onStaleAssessment: () => void }) {
  const { api, openPath } = useHost();
  const uid = useId();
  const a = data.assessment;
  const [choice, setChoice] = useState(0);
  const [note, setNote] = useState('');
  const [preview, setPreview] = useState<PreviewDecisionData | null>(null);
  const [posted, setPosted] = useState<PostDecisionData | null>(null);
  const [error, setError] = useState<{ e: ApiError; kind: 'preview' | 'post' } | null>(null);
  const requestKey = useRef<string>('');
  const [busy, runOnce] = useSingleFlight();
  const path = a.paths[choice] ?? a.paths[0];

  function input(): PreviewDecisionInput {
    return {
      issueKey,
      digest: a.digest,
      note: note.trim() || undefined,
      choice: { source, service: a.request.service, undoDeploymentId: a.request.undoDeploymentId, path: path!.kind, ...(path!.targetDeploymentId ? { targetDeploymentId: path!.targetDeploymentId } : {}) },
    };
  }

  async function doPreview() {
    await runOnce(async () => {
      setError(null);
      const r = await api.previewDecision(input());
      if (!r.ok) return setError({ e: r.error, kind: 'preview' });
      requestKey.current = newRequestKey();
      setPreview(r.data);
    });
  }

  async function doPost() {
    if (!preview) return;
    await runOnce(async () => {
      setError(null);
      const r = await api.postDecision({ ...input(), requestKey: requestKey.current, issueUpdated: preview.issueUpdated });
      if (r.ok) return setPosted(r.data);
      if (r.error.code === 'STALE_ASSESSMENT') {
        setPreview(null);
        onStaleAssessment();
      }
      setError({ e: r.error, kind: 'post' });
    });
  }

  function invalidate() {
    setPreview(null);
    setError(null);
  }

  if (!path) return null;

  if (posted) {
    return (
      <section className="uh-decision" aria-labelledby={`${uid}-h`}>
        <h3 id={`${uid}-h`}>Decision recorded</h3>
        <p role="status" className="hs-callout hs-callout--info" data-testid="decision-posted">
          <span aria-hidden="true">✓ </span>
          {posted.duplicate ? `Already posted to ${posted.issueKey}. No second comment was added.` : `Posted to ${posted.issueKey} as a comment from you.`}{' '}
          <button type="button" className="hs-link-button" onClick={() => openPath(posted.commentPath ?? `/browse/${posted.issueKey}?focusedCommentId=${posted.commentId}`)}>
            Open the comment
          </button>
        </p>
      </section>
    );
  }

  return (
    <section className="uh-decision" aria-labelledby={`${uid}-h`}>
      <h3 id={`${uid}-h`}>Record decision on {issueKey}</h3>
      <fieldset className="hs-fieldset">
        <legend>What will you do?</legend>
        {a.paths.map((p, i) => (
          <label key={i} className="hs-radio hs-radio--block">
            <input
              type="radio"
              name={`${uid}-path`}
              checked={choice === i}
              onChange={() => {
                setChoice(i);
                invalidate();
              }}
            />
            <span>
              <strong>{pathTitle(p, a)}</strong> {p.kind === 'fix-forward' ? <span className="uh-path__always">Always possible</span> : <VerdictChip verdict={p.verdict} size="sm" />}
              <span className="hs-block hs-muted">{p.why}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="hs-field">
        <label htmlFor={`${uid}-note`} className="hs-field__label">
          Note (optional)
        </label>
        <textarea
          id={`${uid}-note`}
          rows={2}
          maxLength={MAX_NOTE}
          value={note}
          onChange={(e) => {
            setNote(e.target.value);
            if (preview) invalidate();
          }}
        />
        <div className="hs-field__count">
          {note.length}/{MAX_NOTE}
        </div>
      </div>
      {!preview ? (
        <button type="button" className="hs-button hs-button--primary" disabled={busy} onClick={() => void doPreview()}>
          {busy ? 'Preparing…' : 'Preview comment'}
        </button>
      ) : (
        <div className="uh-preview-comment">
          <p className="uh-preview__sub">This comment will be posted to {preview.issueKey} as you:</p>
          <blockquote className="uh-comment" data-testid="decision-preview">
            {preview.text}
          </blockquote>
          <div className="hs-action__buttons">
            <button type="button" className="hs-button hs-button--primary" disabled={busy} onClick={() => void doPost()}>
              {busy ? 'Posting…' : `Post to ${preview.issueKey}`}
            </button>
            <button type="button" className="hs-button" disabled={busy} onClick={invalidate}>
              Change
            </button>
          </div>
        </div>
      )}
      {error ? (
        <div className="hs-callout hs-callout--error" role="alert" data-testid="decision-error">
          {error.e.code === 'STALE_ISSUE' ? (
            <>
              <p className="hs-callout__title">{issueKey} changed after your preview.</p>
              <p>Someone edited the issue. Review the preview again before posting; nothing was posted.</p>
              <button
                type="button"
                className="hs-button"
                onClick={() => {
                  setPreview(null);
                  void doPreview();
                }}
              >
                Refresh preview
              </button>
            </>
          ) : error.e.code === 'DECISION_IN_PROGRESS' ? (
            <>
              <p className="hs-callout__title">This decision is still being posted.</p>
              <p>Check {issueKey} in a moment. Trying again is safe: it can’t post twice.</p>
            </>
          ) : error.e.code === 'STALE_ASSESSMENT' ? (
            <>
              <p className="hs-callout__title">The verdict changed after your preview.</p>
              <p>The deploy list was edited, so the verdict above has been recomputed. Check it, then preview again. Nothing was posted.</p>
            </>
          ) : (
            <p>
              <span aria-hidden="true">✕ </span>
              {errorText(error.e)} {error.kind === 'post' ? 'Trying again is safe: it can’t post twice.' : ''}
            </p>
          )}
        </div>
      ) : null}
    </section>
  );
}
