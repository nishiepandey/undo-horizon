import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Deployment, UndoHorizon } from '@engine/types';
import type { AppContext, Source } from '../api';
import { ErrorState, Skeleton, StaleBanner } from '../components/common';
import { DeployTable, Lanes } from '../components/Lanes';
import { Tabs } from '../components/Tabs';
import { VerdictCard } from '../components/VerdictCard';
import { useEngine, useHost, useResource } from '../hooks';
import { deployLabel, lanes } from '../model';
import { CiSetup } from './CiSetup';
import { computeHorizons } from './draft';
import { RecordDeployment, type RecordIntent } from './RecordDeployment';
import { SampleContents, SampleTab } from './SampleTab';
import { LAGGING_READ_RETRY_MS, useLedger, type WriteHead } from './useLedger';

type TabKey = 'deploys' | 'record' | 'ci' | 'sample';

export function ProjectPage() {
  const { api } = useHost();
  const [ctxRes, reloadCtx] = useResource(() => api.getContext(), []);
  return (
    <main className="hs-page uh-page">
      {/* Jira already shows the module title; this h1 is for screen readers only. */}
      <h1 className="hs-sr-only">Undo Horizon</h1>
      {ctxRes.status === 'error' && !ctxRes.data ? (
        <ErrorState error={ctxRes.error} what="Undo Horizon" onRetry={reloadCtx} />
      ) : !ctxRes.data ? (
        <Skeleton rows={3} label="Loading deploys" />
      ) : (
        <ProjectBody ctx={ctxRes.data} reloadCtx={reloadCtx} />
      )}
    </main>
  );
}

function ProjectBody({ ctx, reloadCtx }: { ctx: AppContext; reloadCtx: () => void }) {
  const { api, openPath } = useHost();
  const uid = useId();
  const loaded = useEngine();
  const [source, setSource] = useState<Source>(ctx.ledgerCount === 0 && (ctx.sampleCount ?? ctx.sandboxCount) > 0 ? 'sample' : 'ledger');
  const [tab, setTab] = useState<TabKey>('deploys');
  const [tableView, setTableView] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** A deploy to select once the reloaded list contains it (after Record/Save). */
  const [wanted, setWanted] = useState<string | null>(null);
  const [intent, setIntent] = useState<RecordIntent>({});
  const [intentGen, setIntentGen] = useState(0);
  const [stale, setStale] = useState<{ from?: number; to?: number } | null>(null);
  const [toast, setToast] = useState('');
  const [draft, setDraft] = useState<Deployment | null>(null);

  const { ledger, error: ledgerError, reload: reloadLedger, adoptWrite, classify, resetFloor } = useLedger(api, source);
  const deployments = useMemo(() => ledger?.deployments ?? [], [ledger]);

  const horizons = useMemo<Record<string, UndoHorizon>>(() => {
    if (ledger?.horizons) return Object.fromEntries(ledger.horizons.map((h) => [h.service, h]));
    if (!loaded?.engine || deployments.length === 0) return {};
    try {
      return computeHorizons(loaded.engine, deployments);
    } catch {
      return {};
    }
  }, [ledger, loaded, deployments]);

  // Default selection: the deploy that closed the first lane's horizon (the most informative card), else its newest.
  useEffect(() => {
    if (!ledger) return;
    if (wanted) {
      if (deployments.some((d) => d.id === wanted)) {
        setSelectedId(wanted);
        setWanted(null);
      }
      return;
    }
    if (selectedId && deployments.some((d) => d.id === selectedId)) return;
    const first = lanes(deployments)[0];
    if (!first) return setSelectedId(null);
    const h = horizons[first.service];
    setSelectedId(h?.closedBy?.deploymentId ?? first.deploys[first.deploys.length - 1]!.id);
  }, [ledger, deployments, horizons, selectedId, wanted]);

  const selected = deployments.find((d) => d.id === selectedId) ?? null;
  const [assessRes, reloadAssess] = useResource(
    selected ? () => api.assess({ source, service: selected.service, undoDeploymentId: selected.id }) : null,
    [selected?.id, source, ledger?.revision],
  );
  const assessed = assessRes.data && assessRes.data.assessment.request.undoDeploymentId === selected?.id ? assessRes.data : undefined;

  const retriedAssess = useRef(new Set<string>());
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (assessed?.revision === undefined || !ledger) return;
    const kind = classify(assessed.revision);
    if (kind === 'remote-newer') setStale({ from: ledger.revision, to: assessed.revision });
    else if (kind === 'own-newer') void reloadLedger();
    else if (kind === 'older') {
      // The verdict was computed from a lagging read; ask again once.
      const key = `${assessed.assessment.request.undoDeploymentId}@${ledger.revision}`;
      if (retriedAssess.current.has(key)) return;
      retriedAssess.current.add(key);
      retryTimer.current = setTimeout(reloadAssess, LAGGING_READ_RETRY_MS);
    }
  }, [assessed, ledger, classify, reloadLedger, reloadAssess]);
  useEffect(() => () => clearTimeout(retryTimer.current), []);

  const reloadAll = useCallback(() => {
    setStale(null);
    void reloadLedger();
    reloadCtx();
  }, [reloadCtx, reloadLedger]);

  function openRecord(i: RecordIntent) {
    setIntent(i);
    setIntentGen((g) => g + 1);
    setTab('record');
  }

  const onDraftChange = useCallback((d: Deployment | null) => setDraft(d), []);
  const openIssue = (k: string) => openPath(`/browse/${k}`);
  const isEmpty = ledger && deployments.length === 0;
  const hasSample = (ctx.sampleCount ?? ctx.sandboxCount) > 0 || !!ctx.sample;

  const tabs = [
    { key: 'deploys' as const, label: 'Deploys' },
    { key: 'record' as const, label: intent.editId && tab === 'record' ? `Edit ${deployLabel(intent.editId)}` : 'Record deployment' },
    { key: 'ci' as const, label: 'CI setup' },
    { key: 'sample' as const, label: 'Sample' },
  ];

  return (
    <>
      <div className="uh-topbar">
        {hasSample || source === 'sample' ? (
          <fieldset className="uh-source">
            <legend className="hs-sr-only">Deploy list</legend>
            <span className="uh-source__label" aria-hidden="true">
              Deploy list:
            </span>
            {(
              [
                ['ledger', `${ctx.projectKey} deploys (${ctx.ledgerCount})`],
                ['sample', `Sample (${ctx.sampleCount ?? ctx.sandboxCount})`],
              ] as const
            ).map(([v, label]) => (
              <label key={v} className={`uh-source__opt${source === v ? ' uh-source__opt--on' : ''}`}>
                <input
                  type="radio"
                  name={`${uid}-source`}
                  checked={source === v}
                  onChange={() => {
                    setSource(v);
                    setSelectedId(null);
                    setStale(null);
                  }}
                />
                {label}
              </label>
            ))}
          </fieldset>
        ) : null}
        <span className="hs-spacer" />
        <button type="button" className="hs-button hs-button--subtle" onClick={reloadAll}>
          Refresh
        </button>
      </div>
      {source === 'sample' ? (
        <p className="uh-sample-banner" data-testid="sample-banner">
          <span className="hs-badge hs-badge--sample">Sample</span> Sample data in this project, labelled <code>undo-horizon-sample</code> ·{' '}
          <button type="button" className="hs-link-button" onClick={() => setTab('sample')}>
            Remove on the Sample tab
          </button>
        </p>
      ) : null}
      {stale ? <StaleBanner from={stale.from} to={stale.to} onReload={reloadAll} /> : null}

      <Tabs tabs={tabs} selected={tab} onSelect={setTab} label="Undo Horizon">
        {tab === 'deploys' ? (
          ledgerError && !ledger ? (
            <ErrorState error={ledgerError} what="the deploy list" onRetry={() => void reloadLedger()} />
          ) : !ledger ? (
            <Skeleton rows={3} label="Loading deploys" />
          ) : isEmpty ? (
            <EmptyState ctx={ctx} source={source} onSample={() => setTab('sample')} onRecord={() => openRecord({})} onCi={() => setTab('ci')} />
          ) : (
            <div className="uh-hero">
              <div className="uh-hero__lanes">
                <div className="uh-lanes__bar">
                  <h2 className="uh-h2">Deploys by service</h2>
                  <button type="button" className="hs-button hs-button--subtle" aria-pressed={tableView} onClick={() => setTableView((t) => !t)}>
                    Table view
                  </button>
                </div>
                <p className="hs-muted uh-lanes__help">Each chip is a production deploy, oldest to newest. Its label says whether undoing it (going back to the deploy before) is safe. Use ← → and Enter to pick one.</p>
                {loaded && !loaded.engine && !ledger.horizons ? <p className="hs-callout hs-callout--warning">Undo horizons are unavailable because the verdict engine didn’t load. Pick a deploy to get its verdict from the server.</p> : null}
                {tableView ? (
                  <DeployTable deployments={deployments} horizons={horizons} selectedId={selectedId} onSelect={(d) => setSelectedId(d.id)} />
                ) : (
                  <Lanes deployments={deployments} horizons={horizons} selectedId={selectedId} onSelect={(d) => setSelectedId(d.id)} />
                )}
              </div>
              <div className="uh-hero__card">
                {!selected ? (
                  <p className="hs-muted">Pick a deploy to see whether undoing it is safe.</p>
                ) : assessRes.status === 'error' && !assessed ? (
                  <ErrorState error={assessRes.error} what={`the verdict for ${deployLabel(selected.id)}`} onRetry={reloadAssess} />
                ) : !assessed ? (
                  <Skeleton rows={2} label={`Checking ${deployLabel(selected.id)}`} />
                ) : (
                  <VerdictCard
                    data={assessed}
                    revision={ledger.revision}
                    onOpenIssue={openIssue}
                    onEdit={(id) => openRecord({ editId: id })}
                    onEditSql={(id, path) => openRecord({ editId: id, focusPath: path })}
                    onRecordNext={(svc) => openRecord({ service: svc })}
                  />
                )}
              </div>
            </div>
          )
        ) : tab === 'record' ? (
          !ledger || !loaded ? (
            <Skeleton rows={3} label="Loading form" />
          ) : (
            <RecordDeployment
              key={`${intentGen}-${source}`}
              source={source}
              ledger={ledger}
              loaded={loaded}
              horizons={horizons}
              intent={intent}
              onDraftChange={onDraftChange}
              onCancel={() => setTab('deploys')}
              onStale={(cur) => setStale({ from: ledger.revision, to: cur !== undefined && cur > ledger.revision ? cur : undefined })}
              onSaved={(id, verb, head: WriteHead | null) => {
                setToast(`${verb} ${deployLabel(id)}.`);
                setIntent({});
                setSelectedId(null);
                setWanted(verb === 'Deleted' ? null : id);
                setTab('deploys');
                setStale(null);
                adoptWrite(head);
                reloadCtx();
              }}
            />
          )
        ) : tab === 'ci' ? (
          <CiSetup ctx={ctx} draft={draft} onTokenRotated={reloadCtx} />
        ) : (
          <SampleTab
            ctx={ctx}
            onChanged={(what) => {
              setToast(what === 'created' ? 'Sample created. Showing the sample deploys.' : what === 'reset' ? 'Sample deploys reset.' : 'Sample removed.');
              setSource(what === 'removed' ? 'ledger' : 'sample');
              setSelectedId(null);
              if (what !== 'removed') setTab('deploys');
              resetFloor();
              reloadAll();
            }}
          />
        )}
      </Tabs>
      <div className="hs-toast-region" role="status" aria-live="polite">
        {toast ? (
          <span className="hs-toast">
            {toast}
            <button type="button" className="hs-link-button" onClick={() => setToast('')}>
              Dismiss
            </button>
          </span>
        ) : null}
      </div>
    </>
  );
}

function EmptyState({ ctx, source, onSample, onRecord, onCi }: { ctx: AppContext; source: Source; onSample: () => void; onRecord: () => void; onCi: () => void }) {
  if (source === 'sample')
    return (
      <div className="hs-empty">
        <h2 className="uh-h2">The sample deploy list is empty</h2>
        <p>Reset the sample to get the original deploys back.</p>
        <button type="button" className="hs-button hs-button--primary" onClick={onSample}>
          Go to Sample
        </button>
      </div>
    );
  const hasSample = (ctx.sampleCount ?? ctx.sandboxCount) > 0 || !!ctx.sample;
  return (
    <div className="hs-empty" data-testid="empty-state">
      <h2 className="uh-h2">No deployments recorded for {ctx.projectKey} yet</h2>
      <p className="hs-lede">Undo Horizon tells you whether rolling back a production deploy is safe, from what shipped since: database migrations, saved-record formats, config, flags, one-way operations and other services that rely on it.</p>
      <div className="hs-action__buttons">
        <button type="button" className="hs-button hs-button--primary" onClick={onSample}>
          {hasSample ? 'Use the sample' : 'Try the sample'}
        </button>
        <button type="button" className="hs-button" onClick={onRecord}>
          Record a deployment
        </button>
        <button type="button" className="hs-button" onClick={onCi}>
          {ctx.isProjectAdmin ? 'Connect CI' : 'How CI connects'}
        </button>
      </div>
      {!hasSample ? (
        <details className="uh-details">
          <summary>What the sample creates</summary>
          <SampleContents projectKey={ctx.projectKey} />
        </details>
      ) : null}
    </div>
  );
}
