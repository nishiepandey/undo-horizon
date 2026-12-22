import { useId } from 'react';
import type { Assessment, Reason } from '@engine/types';
import type { AssessData } from '../api';
import { deployLabel, detailWithoutEvidence, evidenceText, LIMITS_SENTENCE, pathTitle, plural, requestSentence, RULE_NAME, SEVERITY_META, shortDigest, verdictHeadline, VERDICT_META } from '../model';
import { Disclosure, IssueChip, VerdictChip } from './common';

function ReasonItem({ r, a, data, onOpenIssue, onEditSql }: { r: Reason; a: Assessment; data: AssessData; onOpenIssue?: (k: string) => void; onEditSql?: (deploymentId: string, path: string) => void }) {
  const sev = SEVERITY_META[r.severity];
  return (
    <li className={`uh-reason uh-reason--${r.severity}`}>
      <p className="uh-reason__head">
        <span className={`uh-sev uh-sev--${r.severity}`}>
          <span aria-hidden="true">{sev.glyph} </span>
          {sev.label}
        </span>
        <span className="uh-reason__rule">{RULE_NAME[r.rule] ?? r.rule}</span>
        <span className="uh-reason__from">from {deployLabel(r.deploymentId, a.request.service)}</span>
      </p>
      <p className="uh-reason__title">{r.title}</p>
      {r.evidence.length ? (
        <ul className="uh-evidence">
          {r.evidence.map((e, i) => {
            const t = evidenceText(e, r);
            return (
              <li key={i}>
                <span className="uh-evidence__label">{t.label}</span>
                {t.code ? <code className="uh-evidence__code">{t.code}</code> : null}
                {t.explain ? <span className="uh-evidence__explain">{t.explain}</span> : null}
                {onEditSql && e.kind === 'migration' ? (
                  <button type="button" className="hs-link-button uh-evidence__edit" onClick={() => onEditSql(r.deploymentId, e.ref)}>
                    Edit this SQL{' '}<span className="hs-sr-only">in {e.ref}</span>
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {detailWithoutEvidence(r) ? <p className="uh-reason__detail">{detailWithoutEvidence(r)}</p> : null}
      {r.mitigableByFlag ? (
        <p className="uh-reason__flag">
          <span aria-hidden="true">⚑ </span>Turning off flag <code>{r.mitigableByFlag}</code> avoids this without a rollback.
        </p>
      ) : null}
      {r.issueKey ? (
        <p className="uh-reason__owner">
          <span className="hs-muted">Owner issue: </span>
          <IssueChip issueKey={r.issueKey} info={data.issues[r.issueKey]} onOpen={onOpenIssue} />
        </p>
      ) : null}
    </li>
  );
}

export function VerdictCard({
  data,
  compact = false,
  revision,
  onOpenIssue,
  onEdit,
  onEditSql,
  onRecordNext,
}: {
  data: AssessData;
  compact?: boolean;
  revision?: number;
  onOpenIssue?: (k: string) => void;
  onEdit?: (deploymentId: string) => void;
  onEditSql?: (deploymentId: string, path: string) => void;
  onRecordNext?: (service: string) => void;
}) {
  const a = data.assessment;
  const id = useId();
  const svc = a.request.service;
  const m = VERDICT_META[a.verdict];
  const safest = a.paths[0];
  const blocking = a.reasons.filter((r) => r.severity !== 'info');
  const shown = compact ? a.reasons.slice(0, 3) : a.reasons;
  const rest = compact ? a.reasons.slice(3) : [];
  const announce = `Undo ${deployLabel(a.request.undoDeploymentId)}: ${m.word}. ${plural(blocking.length, 'reason')}.`;
  const Heading = compact ? 'h3' : 'h2';
  const Section = compact ? 'h4' : 'h3';
  const Mini = compact ? 'h5' : 'h4';

  return (
    <section className={`uh-card uh-card--${m.tone}${compact ? ' uh-card--compact' : ''}`} aria-labelledby={`${id}-h`} data-testid="verdict-card">
      <Heading id={`${id}-h`} className="uh-card__title">
        If you undo {deployLabel(a.request.undoDeploymentId)}
      </Heading>
      <div className="uh-card__verdict">
        <VerdictChip verdict={a.verdict} size="lg" />
        <p className="uh-card__headline">{verdictHeadline(a)}</p>
      </div>
      <p className="uh-card__request">{requestSentence(a)}</p>
      {onEdit || onRecordNext ? (
        <div className="uh-card__actions">
          {onEdit ? (
            <button type="button" className="hs-button" onClick={() => onEdit(a.request.undoDeploymentId)}>
              Edit {deployLabel(a.request.undoDeploymentId)}
            </button>
          ) : null}
          {onRecordNext ? (
            <button type="button" className="hs-button" onClick={() => onRecordNext(svc)}>
              Record next {svc} deploy
            </button>
          ) : null}
        </div>
      ) : null}
      {/* Announced when the verdict or its reasons change (another chip, an edit, a reload). */}
      <p role="status" aria-live="polite" aria-atomic="true" className="hs-sr-only">
        {announce}
      </p>
      {safest && !compact ? (
        <p className="uh-card__safest">
          <strong>Safest option: </strong>
          {pathTitle(safest, a)}
          {safest.kind !== 'fix-forward' ? (
            <>
              {' '}
              <VerdictChip verdict={safest.verdict} size="sm" />
            </>
          ) : null}
          <span className="hs-muted"> {safest.why}</span>
        </p>
      ) : null}
      {data.hiddenCount > 0 ? (
        <p className="hs-callout hs-callout--info" data-testid="hidden-note">
          <span aria-hidden="true">ⓘ </span>
          {plural(data.hiddenCount, 'linked issue is', 'linked issues are')} hidden by your Jira permissions. The verdict is unaffected.
        </p>
      ) : null}

      <Section className="uh-card__section">{a.reasons.length ? `Why (${a.reasons.length})` : 'Why'}</Section>
      {a.reasons.length === 0 ? (
        <p>Nothing recorded since {a.targetDeploymentId ? deployLabel(a.targetDeploymentId, svc) : 'the earlier build'} blocks this rollback.</p>
      ) : (
        <ol className="uh-reasons">
          {shown.map((r, i) => (
            <ReasonItem key={i} r={r} a={a} data={data} onOpenIssue={onOpenIssue} onEditSql={onEditSql} />
          ))}
        </ol>
      )}
      {rest.length ? (
        <Disclosure label={`Show ${plural(rest.length, 'more reason')}`}>
          <ol className="uh-reasons" start={shown.length + 1}>
            {rest.map((r, i) => (
              <ReasonItem key={i} r={r} a={a} data={data} onOpenIssue={onOpenIssue} onEditSql={onEditSql} />
            ))}
          </ol>
        </Disclosure>
      ) : null}

      {!compact ? (
        <>
          <Section className="uh-card__section">What you can do (safest first)</Section>
          <ol className="uh-paths">
            {a.paths.map((p, i) => (
              <li key={i} className="uh-path">
                <p className="uh-path__head">
                  {p.kind === 'fix-forward' ? <span className="uh-path__always">Always possible</span> : <VerdictChip verdict={p.verdict} size="sm" />}
                  <strong>{pathTitle(p, a)}</strong>
                </p>
                <p className="hs-muted">{p.why}</p>
                {p.steps.length ? (
                  <ul className="uh-path__steps">
                    {p.steps.map((s, j) => (
                      <li key={j}>{s.text}</li>
                    ))}
                  </ul>
                ) : null}
              </li>
            ))}
          </ol>
        </>
      ) : null}

      <p className="uh-card__limits">
        <span aria-hidden="true">ⓘ </span>
        {LIMITS_SENTENCE}
      </p>
      <Disclosure label={`Assumptions (${a.assumptions.length}) and limitations (${a.limitations.length})`}>
        <Mini className="uh-card__mini">This verdict assumes</Mini>
        <ul className="hs-plain-list">
          {a.assumptions.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
        <Mini className="uh-card__mini">Undo Horizon can’t see</Mini>
        <ul className="hs-plain-list">
          {a.limitations.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
      </Disclosure>
      <p className="uh-card__digest">
        Digest <code title={a.digest}>{shortDigest(a.digest)}</code> · engine {a.engineVersion}
        {revision !== undefined ? ` · deploy list revision ${revision}` : ''}
      </p>
    </section>
  );
}
