import { useId, useMemo, useState } from 'react';
import type { Deployment, UndoHorizon } from '@engine/types';
import type { ApiResult, LedgerData, Source } from '../api';
import { ErrorState, Skeleton, VerdictChip } from '../components/common';
import { RecordDecision } from '../components/RecordDecision';
import { VerdictCard } from '../components/VerdictCard';
import { useEngine, useHost, useResource } from '../hooks';
import { deployLabel, shortTime } from '../model';
import { computeHorizons } from './draft';

interface Entry {
  source: Source;
  d: Deployment;
}

const SOURCE_LABEL: Record<Source, string> = { ledger: 'Project deploys', sample: 'Sample' };

export function IssuePanel({ issueKey }: { issueKey: string }) {
  const { api, openPath } = useHost();
  const uid = useId();
  const loaded = useEngine();
  const [res, reload] = useResource(async (): Promise<ApiResult<{ ledger: LedgerData; sample: LedgerData | null }>> => {
    const ctx = await api.getContext();
    if (!ctx.ok) return ctx;
    const ledger = await api.listDeployments({ source: 'ledger' });
    if (!ledger.ok) return ledger;
    const sample = (ctx.data.sampleCount ?? ctx.data.sandboxCount) > 0 || !!ctx.data.sample ? await api.listDeployments({ source: 'sample' }) : null;
    return { ok: true, data: { ledger: ledger.data, sample: sample && sample.ok ? sample.data : null } };
  }, [issueKey]);
  const [picked, setPicked] = useState<{ source: Source; id: string } | null>(null);
  const [pickOther, setPickOther] = useState(false);

  const all: Entry[] = useMemo(() => {
    if (!res.data) return [];
    return [...res.data.ledger.deployments.map((d) => ({ source: 'ledger' as const, d })), ...(res.data.sample?.deployments ?? []).map((d) => ({ source: 'sample' as const, d }))];
  }, [res.data]);
  const shipped = all.filter((e) => e.d.issueKeys.includes(issueKey)).sort((a, b) => b.d.deployedAt.localeCompare(a.d.deployedAt));
  const horizons = useMemo(() => {
    const out: Record<Source, Record<string, UndoHorizon>> = { ledger: {}, sample: {} };
    if (!res.data || !loaded?.engine) return out;
    try {
      out.ledger = res.data.ledger.horizons ? Object.fromEntries(res.data.ledger.horizons.map((h) => [h.service, h])) : computeHorizons(loaded.engine, res.data.ledger.deployments);
      if (res.data.sample) out.sample = res.data.sample.horizons ? Object.fromEntries(res.data.sample.horizons.map((h) => [h.service, h])) : computeHorizons(loaded.engine, res.data.sample.deployments);
    } catch {
      /* chips then show no verdict; the card still comes from the server */
    }
    return out;
  }, [res.data, loaded]);
  const verdictOf = (e: Entry) => horizons[e.source][e.d.service]?.perDeploy.find((p) => p.deploymentId === e.d.id)?.verdict;

  const current = picked ?? (shipped[0] ? { source: shipped[0].source, id: shipped[0].d.id } : null);
  const currentEntry = current ? all.find((e) => e.source === current.source && e.d.id === current.id) : undefined;
  const [assessRes, reloadAssess] = useResource(
    currentEntry ? () => api.assess({ source: currentEntry.source, service: currentEntry.d.service, undoDeploymentId: currentEntry.d.id }) : null,
    [currentEntry?.source, currentEntry?.d.id],
  );
  const assessed = assessRes.data && currentEntry && assessRes.data.assessment.request.undoDeploymentId === currentEntry.d.id ? assessRes.data : undefined;

  return (
    <main className="uh-panel">
      <h1 className="hs-sr-only">Undo Horizon for {issueKey}</h1>
      {res.status === 'error' && !res.data ? (
        <ErrorState error={res.error} what="deploys" onRetry={reload} />
      ) : !res.data ? (
        <Skeleton rows={2} label="Loading deploys" />
      ) : (
        <>
          {shipped.length === 0 ? (
            <div className="hs-empty hs-empty--compact" data-testid="issue-empty">
              <p className="uh-panel__title">No recorded deploy shipped {issueKey}.</p>
              <p className="hs-muted">Deploys list the issues they ship. You can still check any recorded deploy for this incident.</p>
            </div>
          ) : (
            <>
              <h2 className="uh-panel__title" id={`${uid}-list`}>
                Deploys that shipped {issueKey}
              </h2>
              <ul className="uh-panel__list" aria-labelledby={`${uid}-list`}>
                {shipped.map((e) => {
                  const v = verdictOf(e);
                  const on = currentEntry?.d.id === e.d.id && currentEntry.source === e.source;
                  return (
                    <li key={`${e.source}:${e.d.id}`}>
                      <button type="button" className={`uh-panel__deploy${on ? ' uh-panel__deploy--on' : ''}`} aria-pressed={on} onClick={() => setPicked({ source: e.source, id: e.d.id })}>
                        <span className="uh-chip__id">{deployLabel(e.d.id)}</span>
                        {v ? <VerdictChip verdict={v} size="sm" /> : null}
                        <span className="hs-muted">{shortTime(e.d.deployedAt)}</span>
                        {e.source === 'sample' ? <span className="hs-badge hs-badge--sample">sample</span> : null}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          {all.length > 0 ? (
            pickOther || shipped.length === 0 ? (
              <div className="hs-field">
                <label htmlFor={`${uid}-other`} className="hs-field__label">
                  Check another deploy
                </label>
                <select
                  id={`${uid}-other`}
                  value={current && !shipped.some((e) => e.d.id === current.id && e.source === current.source) ? `${current.source}:${current.id}` : ''}
                  onChange={(ev) => {
                    const [s, ...rest] = ev.target.value.split(':');
                    if (s) setPicked({ source: s as Source, id: rest.join(':') });
                  }}
                >
                  <option value="">Choose a deploy…</option>
                  {(['ledger', 'sample'] as const).map((s) => {
                    const items = all.filter((e) => e.source === s);
                    return items.length ? (
                      <optgroup key={s} label={SOURCE_LABEL[s]}>
                        {items
                          .sort((a, b) => a.d.service.localeCompare(b.d.service) || b.d.seq - a.d.seq)
                          .map((e) => (
                            <option key={e.d.id} value={`${s}:${e.d.id}`}>
                              {deployLabel(e.d.id)}
                            </option>
                          ))}
                      </optgroup>
                    ) : null;
                  })}
                </select>
              </div>
            ) : (
              <button type="button" className="hs-link-button" onClick={() => setPickOther(true)}>
                Check another deploy
              </button>
            )
          ) : (
            <p className="hs-muted">No deploys are recorded in this project yet. Record them from the project’s Undo Horizon page.</p>
          )}
          {currentEntry ? (
            assessRes.status === 'error' && !assessed ? (
              <ErrorState error={assessRes.error} what={`the verdict for ${deployLabel(currentEntry.d.id)}`} onRetry={reloadAssess} />
            ) : !assessed ? (
              <Skeleton rows={2} label="Checking rollback" />
            ) : (
              <>
                {currentEntry.source === 'sample' ? (
                  <p className="uh-sample-banner">
                    <span className="hs-badge hs-badge--sample">Sample</span> This verdict is from the sample deploy list, not real deploys.
                  </p>
                ) : null}
                <VerdictCard data={assessed} compact onOpenIssue={(k) => openPath(`/browse/${k}`)} />
                <RecordDecision key={`${currentEntry.source}:${currentEntry.d.id}`} issueKey={issueKey} source={currentEntry.source} data={assessed} onStaleAssessment={reloadAssess} />
              </>
            )
          ) : null}
        </>
      )}
    </main>
  );
}
