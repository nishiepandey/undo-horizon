import { useRef, useState, type KeyboardEvent } from 'react';
import type { Deployment, UndoHorizon, Verdict } from '@engine/types';
import { deployLabel, horizonSentence, lanes, shortTime, VERDICT_META } from '../model';
import { VerdictChip } from './common';

export function HorizonBadge({ horizon }: { horizon: UndoHorizon | undefined }) {
  if (!horizon) return <p className="uh-horizon uh-horizon--empty">Undo horizon unavailable: the engine could not be loaded.</p>;
  const s = horizonSentence(horizon);
  return (
    <p className={`uh-horizon uh-horizon--${s.tone}`} data-testid={`horizon-${horizon.service}`}>
      <span aria-hidden="true" className="uh-horizon__glyph">
        {s.glyph}
      </span>
      <span>
        <span className="uh-horizon__text">{s.text}</span>
        {s.plain ? <span className="uh-horizon__plain">{s.plain}</span> : null}
      </span>
    </p>
  );
}

function verdictFor(h: UndoHorizon | undefined, id: string): Verdict | undefined {
  return h?.perDeploy.find((p) => p.deploymentId === id)?.verdict;
}

/** One lane per service: a roving-tabindex listbox of deploy chips in rollout order (←/→, Home/End, Enter). */
function Lane({ service, deploys, horizon, selectedId, onSelect }: { service: string; deploys: Deployment[]; horizon?: UndoHorizon; selectedId: string | null; onSelect: (d: Deployment) => void }) {
  const refs = useRef<(HTMLLIElement | null)[]>([]);
  const selectedIndex = deploys.findIndex((d) => d.id === selectedId);
  const [focusIndex, setFocusIndex] = useState(selectedIndex >= 0 ? selectedIndex : deploys.length - 1);
  const active = selectedIndex >= 0 && focusIndex < 0 ? selectedIndex : Math.min(Math.max(focusIndex, 0), deploys.length - 1);
  const horizonIdx = horizon?.safeBackTo ? deploys.findIndex((d) => d.id === horizon.safeBackTo) : -1;
  const headingId = `lane-${service}`;

  function move(i: number) {
    setFocusIndex(i);
    refs.current[i]?.focus();
  }
  function onKeyDown(e: KeyboardEvent<HTMLLIElement>, i: number) {
    const last = deploys.length - 1;
    if (e.key === 'ArrowRight') move(i === last ? last : i + 1);
    else if (e.key === 'ArrowLeft') move(i === 0 ? 0 : i - 1);
    else if (e.key === 'Home') move(0);
    else if (e.key === 'End') move(last);
    else if (e.key === 'Enter' || e.key === ' ') onSelect(deploys[i]!);
    else return;
    e.preventDefault();
  }

  return (
    <section className="uh-lane" aria-labelledby={headingId}>
      <h3 id={headingId} className="uh-lane__name">
        {service}
      </h3>
      <HorizonBadge horizon={horizon} />
      <ul role="listbox" aria-orientation="horizontal" aria-label={`${service} deploys, oldest to newest. Pick one to see whether undoing it is safe.`} className="uh-chips">
        {deploys.map((d, i) => {
          const v = verdictFor(horizon, d.id);
          const beyond = horizonIdx >= 0 && i < horizonIdx;
          const isHorizon = i === horizonIdx;
          const sel = d.id === selectedId;
          return (
            <li
              key={d.id}
              ref={(el) => {
                refs.current[i] = el;
              }}
              role="option"
              aria-selected={sel}
              tabIndex={i === active ? 0 : -1}
              className={`uh-chip${sel ? ' uh-chip--selected' : ''}${beyond ? ' uh-chip--beyond' : ''}${isHorizon ? ' uh-chip--horizon' : ''}`}
              aria-label={`${deployLabel(d.id)}, deployed ${shortTime(d.deployedAt)}. Undo: ${v ? VERDICT_META[v].word : 'not computed'}${isHorizon ? '. Furthest safe rollback target' : ''}${d.source === 'sandbox' ? '. Sample' : ''}`}
              onClick={() => {
                setFocusIndex(i);
                onSelect(d);
              }}
              onKeyDown={(e) => onKeyDown(e, i)}
              data-testid={`chip-${d.id}`}
            >
              {isHorizon ? (
                <span className="uh-chip__horizon" aria-hidden="true">
                  ↶ safe back to here
                </span>
              ) : null}
              <span className="uh-chip__id" aria-hidden="true">
                {deployLabel(d.id, service)}
              </span>
              <span aria-hidden="true">{v ? <VerdictChip verdict={v} size="sm" label={VERDICT_META[v].short} /> : <span className="hs-muted">—</span>}</span>
              <span className="uh-chip__time" aria-hidden="true">
                {shortTime(d.deployedAt)}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function Lanes({ deployments, horizons, selectedId, onSelect }: { deployments: Deployment[]; horizons: Record<string, UndoHorizon>; selectedId: string | null; onSelect: (d: Deployment) => void }) {
  return (
    <div className="uh-lanes">
      {lanes(deployments).map((l) => (
        <Lane key={l.service} service={l.service} deploys={l.deploys} horizon={horizons[l.service]} selectedId={selectedId} onSelect={onSelect} />
      ))}
    </div>
  );
}

export function DeployTable({ deployments, horizons, selectedId, onSelect }: { deployments: Deployment[]; horizons: Record<string, UndoHorizon>; selectedId: string | null; onSelect: (d: Deployment) => void }) {
  return (
    <table className="hs-table uh-table">
      <caption className="hs-sr-only">Deploys in rollout order, with the verdict for undoing each one</caption>
      <thead>
        <tr>
          <th scope="col">Service</th>
          <th scope="col">Deploy</th>
          <th scope="col">Deployed</th>
          <th scope="col">Issues</th>
          <th scope="col">If undone (back to the deploy before)</th>
          <th scope="col">
            <span className="hs-sr-only">Action</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {lanes(deployments).flatMap((l) =>
          [...l.deploys].reverse().map((d) => {
            const v = verdictFor(horizons[l.service], d.id);
            return (
              <tr key={d.id} aria-current={d.id === selectedId ? 'true' : undefined}>
                <td>{l.service}</td>
                <th scope="row">{deployLabel(d.id, l.service)}</th>
                <td>{shortTime(d.deployedAt)}</td>
                <td>{d.issueKeys.join(', ') || '—'}</td>
                <td>{v ? <VerdictChip verdict={v} size="sm" /> : '—'}</td>
                <td>
                  <button type="button" className="hs-link-button" onClick={() => onSelect(d)}>
                    {d.id === selectedId ? 'Showing' : 'Show verdict'}
                    {' '}<span className="hs-sr-only">for {deployLabel(d.id)}</span>
                  </button>
                </td>
              </tr>
            );
          }),
        )}
      </tbody>
    </table>
  );
}
