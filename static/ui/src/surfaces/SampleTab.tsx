import { useId, useState } from 'react';
import type { ApiError, AppContext } from '../api';
import { errorText } from '../components/common';
import { useHost, useSingleFlight } from '../hooks';
import { SAMPLE_ISSUE_TITLES, SAMPLE_LABEL, SAMPLE_VERSION_NAME } from '../model';

export function SampleContents({ projectKey }: { projectKey: string }) {
  return (
    <>
      <p>Creating the sample adds, in {projectKey}:</p>
      <ul className="hs-plain-list">
        <li>
          1 fix version, “{SAMPLE_VERSION_NAME}”, and these {SAMPLE_ISSUE_TITLES.length} issues labelled <code>{SAMPLE_LABEL}</code>, so reasons link to real owners:
          <ol className="hs-plain-list">
            {SAMPLE_ISSUE_TITLES.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ol>
        </li>
        <li>A sample deploy list for this project, stored in the app (not in Jira): checkout #1428–#1433 and billing #86–#88, marked as sample. Everyone in {projectKey} can see it.</li>
      </ul>
      <p className="hs-muted">Nothing else in Jira is touched. Remove sample deletes exactly these items.</p>
    </>
  );
}

export function SampleTab({ ctx, onChanged }: { ctx: AppContext; onChanged: (what: 'created' | 'reset' | 'removed') => void }) {
  const { api } = useHost();
  const id = useId();
  const [confirm, setConfirm] = useState<'create' | 'remove' | 'reset' | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, runOnce] = useSingleFlight();
  const exists = (ctx.sampleCount ?? ctx.sandboxCount) > 0 || !!ctx.sample;

  async function act(kind: 'create' | 'remove' | 'reset') {
    await runOnce(async () => {
      setError(null);
      const r = kind === 'create' ? await api.createSample({ confirm: true }) : kind === 'remove' ? await api.removeSample({ confirm: true }) : await api.resetSample({ confirm: true });
      if (!r.ok) return setError(r.error);
      setConfirm(null);
      onChanged(kind === 'create' ? 'created' : kind === 'remove' ? 'removed' : 'reset');
    });
  }

  return (
    <section aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`}>Sample</h2>
      {!exists ? (
        <>
          <p className="hs-lede">Try Undo Horizon on a small, made-up incident before connecting your own deploys. You can change any sample deploy and watch the verdicts move.</p>
          <SampleContents projectKey={ctx.projectKey} />
          {confirm === 'create' ? (
            <div className="hs-action" role="group" aria-labelledby={`${id}-c`}>
              <p id={`${id}-c`} className="hs-action__title">
                Create 1 fix version and {SAMPLE_ISSUE_TITLES.length} issues in {ctx.projectKey}?
              </p>
              <div className="hs-action__buttons">
                <button type="button" className="hs-button hs-button--primary" disabled={busy} onClick={() => void act('create')}>
                  {busy ? 'Creating…' : 'Create sample'}
                </button>
                <button type="button" className="hs-button" onClick={() => setConfirm(null)}>
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button type="button" className="hs-button hs-button--primary" onClick={() => setConfirm('create')}>
              Create sample…
            </button>
          )}
        </>
      ) : (
        <>
          <p className="hs-lede">
            The sample is in {ctx.projectKey}
            {ctx.sample?.issueKeys.length ? <> (issues {ctx.sample.issueKeys.join(', ')}, fix version “{ctx.sample.versionName}”)</> : null}. Switch the deploy list to “Sample” to use it.
          </p>
          <div className="hs-action__buttons">
            {confirm === 'reset' ? (
              <span className="uh-confirm" role="group" aria-label="Confirm reset">
                Undo every edit to the sample deploys? The sample issues stay.
                <button type="button" className="hs-button hs-button--primary" disabled={busy} onClick={() => void act('reset')}>
                  Reset sample deploys
                </button>
                <button type="button" className="hs-button" onClick={() => setConfirm(null)}>
                  Cancel
                </button>
              </span>
            ) : confirm === 'remove' ? (
              <span className="uh-confirm" role="group" aria-label="Confirm remove">
                Delete the sample deploy list{ctx.sample?.issueKeys.length ? `, the issues ${ctx.sample.issueKeys.join(', ')} and the fix version “${ctx.sample.versionName}”` : ''}? This can’t be undone. Nothing else is touched.
                <button type="button" className="hs-button hs-button--danger" disabled={busy} onClick={() => void act('remove')}>
                  {busy ? 'Removing…' : 'Remove sample'}
                </button>
                <button type="button" className="hs-button" onClick={() => setConfirm(null)}>
                  Cancel
                </button>
              </span>
            ) : (
              <>
                <button type="button" className="hs-button" onClick={() => setConfirm('reset')}>
                  Reset sample deploys…
                </button>
                <button type="button" className="hs-button" onClick={() => setConfirm('remove')}>
                  Remove sample…
                </button>
              </>
            )}
          </div>
        </>
      )}
      {error ? (
        <div className="hs-callout hs-callout--error" role="alert">
          <p>
            <span aria-hidden="true">✕ </span>
            {errorText(error)}
          </p>
        </div>
      ) : null}
    </section>
  );
}
