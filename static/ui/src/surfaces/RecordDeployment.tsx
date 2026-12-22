import { useDeferredValue, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ConfigChange, Deployment, IrreversibleOp, UndoHorizon, ValidationIssue } from '@engine/types';
import type { ApiError, LedgerData, Source } from '../api';
import { errorText, Field, VerdictChip } from '../components/common';
import type { LoadedEngine } from '../engine';
import { useHost, useSingleFlight } from '../hooks';
import { deployLabel, horizonSentence, plural } from '../model';
import { writeHead, type WriteHead } from './useLedger';
import { computePreview, draftFrom, draftId, emptyDraft, nextSeq, toDeployment, validateDraft, type Draft } from './draft';

export interface RecordIntent {
  /** Edit this deploy; otherwise a new one. */
  editId?: string;
  /** New deploy for this service (seq prefilled to the next number). */
  service?: string;
  /** Focus the SQL of this migration file when the form opens (the "Edit this SQL" shortcut). */
  focusPath?: string;
}

const CONFIG_CHANGES: { v: ConfigChange['change']; label: string }[] = [
  { v: 'added', label: 'Added' },
  { v: 'removed', label: 'Removed' },
  { v: 'renamed', label: 'Renamed' },
  { v: 'changed', label: 'Value changed' },
];
const OP_KINDS: { v: IrreversibleOp['kind']; label: string }[] = [
  { v: 'data-backfill', label: 'Data backfill' },
  { v: 'data-delete', label: 'Data deleted' },
  { v: 'external-contract', label: 'Partner/API switched' },
  { v: 'notification-sent', label: 'Emails or notifications sent' },
  { v: 'other', label: 'Other' },
];

function ThreeState<T extends string>({ legend, name, value, options, onChange, hint }: { legend: string; name: string; value: T; options: { v: T; label: string }[]; onChange: (v: T) => void; hint?: ReactNode }) {
  return (
    <fieldset className="hs-fieldset">
      <legend>{legend}</legend>
      {hint ? <div className="hs-field__hint">{hint}</div> : null}
      <div className="hs-radio-row">
        {options.map((o) => (
          <label key={o.v} className="hs-radio">
            <input type="radio" name={name} value={o.v} checked={value === o.v} onChange={() => onChange(o.v)} />
            {o.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export function RecordDeployment({
  source,
  ledger,
  loaded,
  horizons,
  intent,
  onSaved,
  onStale,
  onDraftChange,
  onCancel,
}: {
  source: Source;
  ledger: LedgerData;
  loaded: LoadedEngine;
  horizons: Record<string, UndoHorizon>;
  intent: RecordIntent;
  onSaved: (id: string, verb: 'Recorded' | 'Updated' | 'Deleted', head: WriteHead | null) => void;
  onStale: (current?: number) => void;
  onDraftChange: (d: Deployment | null) => void;
  onCancel: () => void;
}) {
  const { api } = useHost();
  const uid = useId();
  const deployments = ledger.deployments;
  const editing = intent.editId ? deployments.find((d) => d.id === intent.editId) : undefined;
  const [draft, setDraft] = useState<Draft>(() => (editing ? draftFrom(editing) : emptyDraft(deployments, new Date(), intent.service)));
  const [touched, setTouched] = useState<Set<string>>(new Set());
  const [submitted, setSubmitted] = useState(false);
  const [serverIssues, setServerIssues] = useState<ValidationIssue[]>([]);
  const [error, setError] = useState<ApiError | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, runOnce] = useSingleFlight();
  const formRef = useRef<HTMLFormElement>(null);
  const engine = loaded.engine;

  const set = (patch: Partial<Draft>) => {
    setServerIssues([]);
    setDraft((d) => ({ ...d, ...patch }));
  };
  const touch = (k: string) => setTouched((t) => (t.has(k) ? t : new Set(t).add(k)));

  useEffect(() => {
    if (!intent.focusPath) return;
    const i = draft.migrations.findIndex((m) => m.path === intent.focusPath);
    const el = document.getElementById(`${uid}-mig-${i}-sql`) as HTMLTextAreaElement | null;
    el?.focus();
    el?.select();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const issues = useMemo(() => [...serverIssues, ...validateDraft(engine, draft, deployments, source)], [engine, draft, deployments, source, serverIssues]);
  const dep = useMemo(() => toDeployment(draft, source), [draft, source]);
  useEffect(() => onDraftChange(issues.length ? null : dep), [dep, issues.length, onDraftChange]);

  function errorFor(path: string, key = path): string | undefined {
    if (!submitted && !touched.has(key)) return undefined;
    return issues.find((i) => i.path === path || i.path.startsWith(`${path}[`) || i.path.startsWith(`${path}.`))?.message;
  }
  const inv = (path: string, key = path) => {
    const e = errorFor(path, key);
    return e ? { 'aria-invalid': true as const, 'aria-describedby': `${uid}-${key.replace(/[^\w-]/g, '_')}-err` } : {};
  };
  const Err = ({ path, k = path }: { path: string; k?: string }) => {
    const e = errorFor(path, k);
    return e ? (
      <div className="hs-field__error" id={`${uid}-${k.replace(/[^\w-]/g, '_')}-err`}>
        <span aria-hidden="true">✕ </span>
        {e}
      </div>
    ) : null;
  };

  // Live preview of how the verdicts change, computed by the engine in the browser (nothing is saved).
  const deferred = useDeferredValue(draft);
  const preview = useMemo(() => {
    if (!engine) return { kind: 'unavailable' as const };
    const d = toDeployment(deferred, source);
    if (validateDraft(engine, deferred, deployments, source).length) return { kind: 'invalid' as const };
    try {
      return { kind: 'ok' as const, p: computePreview(engine, deployments, d, horizons), dep: d };
    } catch (e) {
      return { kind: 'error' as const, message: String(e) };
    }
  }, [engine, deferred, deployments, source, horizons]);

  async function save() {
    setSubmitted(true);
    setError(null);
    if (issues.length) {
      const first = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
      first?.focus();
      return;
    }
    await runOnce(async () => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { source: _s, ...payload } = dep;
      const r = await api.upsertDeployment({ source, deployment: payload, expectedRevision: ledger.revision });
      if (r.ok) return onSaved(dep.id, editing ? 'Updated' : 'Recorded', writeHead(r.data));
      if (r.error.code === 'STALE_REVISION') return onStale(r.error.currentRevision);
      if (r.error.code === 'INVALID' && r.error.issues?.length) {
        setServerIssues(r.error.issues.map((i) => ({ ...i, path: i.path.replace(/^deployment\./, '') })));
      }
      setError(r.error);
    });
  }

  async function remove() {
    if (!editing) return;
    await runOnce(async () => {
      const r = await api.deleteDeployment({ source, id: editing.id, expectedRevision: ledger.revision });
      if (r.ok) return onSaved(editing.id, 'Deleted', writeHead(r.data));
      if (r.error.code === 'STALE_REVISION') return onStale(r.error.currentRevision);
      setError(r.error);
    });
  }

  const services = [...new Set(deployments.map((d) => d.service))].sort();
  const others = deployments.filter((d) => d.service !== draft.service.trim()).sort((a, b) => a.service.localeCompare(b.service) || b.seq - a.seq);
  const id = draftId(draft);

  return (
    <section aria-labelledby={`${uid}-h`} className="uh-record">
      <h2 id={`${uid}-h`}>{editing ? `Edit ${deployLabel(editing.id)}` : 'Record a deployment'}</h2>
      <p className="hs-lede">
        {editing
          ? 'Change what this deploy shipped. The preview shows how every verdict would change before you save.'
          : 'Usually CI sends this automatically. Fill in what this deploy shipped; the preview shows how the verdicts would change before you save.'}
        {source === 'sample' ? ' You are editing the sample deploy list, not real deploys.' : ''}
      </p>
      <div className="uh-record__grid">
        <form
          ref={formRef}
          className="hs-form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <div className="uh-row2">
            <Field label="Service" htmlFor={`${uid}-service`} error={undefined} hint="Lowercase, e.g. checkout">
              <input
                id={`${uid}-service`}
                list={`${uid}-services`}
                value={draft.service}
                readOnly={!!editing}
                onBlur={() => touch('service')}
                onChange={(e) => {
                  const svc = e.target.value;
                  set({ service: svc, seq: svc && !editing ? String(nextSeq(deployments, svc.trim())) : draft.seq });
                }}
                {...inv('service')}
              />
              <datalist id={`${uid}-services`}>
                {services.map((s) => (
                  <option key={s} value={s} />
                ))}
              </datalist>
              <Err path="service" />
            </Field>
            <Field label="Deploy number" htmlFor={`${uid}-seq`} hint="Rollout order within the service">
              <input id={`${uid}-seq`} inputMode="numeric" value={draft.seq} readOnly={!!editing} onBlur={() => touch('seq')} onChange={(e) => set({ seq: e.target.value.trim() })} {...inv('seq')} />
              <Err path="seq" />
            </Field>
          </div>
          <p className="hs-muted uh-record__id">
            Deploy id: <code>{id}</code>
          </p>
          <div className="uh-row2">
            <Field label="Environment" htmlFor={`${uid}-env`}>
              <input id={`${uid}-env`} value={draft.environment} onBlur={() => touch('environment')} onChange={(e) => set({ environment: e.target.value })} {...inv('environment')} />
              <Err path="environment" />
            </Field>
            <Field label="Deployed at (UTC)" htmlFor={`${uid}-at`}>
              <input id={`${uid}-at`} type="datetime-local" value={draft.deployedAt} onBlur={() => touch('deployedAt')} onChange={(e) => set({ deployedAt: e.target.value })} {...inv('deployedAt')} />
              <Err path="deployedAt" />
            </Field>
          </div>
          <Field label="Jira issues shipped" htmlFor={`${uid}-issues`} hint="Issue keys, separated by commas or spaces. Reasons link to these owners.">
            <input id={`${uid}-issues`} value={draft.issueKeys} placeholder="PAY-21, PAY-19" onBlur={() => touch('issueKeys')} onChange={(e) => set({ issueKeys: e.target.value.toUpperCase() })} {...inv('issueKeys')} />
            <Err path="issueKeys" />
          </Field>

          <ThreeState
            legend="Database migrations"
            name={`${uid}-mig`}
            value={draft.migrationsMode}
            onChange={(v) => set({ migrationsMode: v, migrations: v === 'sql' && draft.migrations.length === 0 ? [{ path: 'db/migrations/', sql: '' }] : draft.migrations })}
            options={[
              { v: 'none', label: 'None' },
              { v: 'sql', label: 'Paste SQL files' },
              { v: 'missing', label: 'Not known (evidence unavailable)' },
            ]}
            hint="Each statement is classified: adding things is safe to keep; dropping or rewriting data blocks a rollback."
          />
          {draft.migrationsMode === 'missing' ? <p className="uh-note-unknown">Rollbacks that revert this deploy will show UNKNOWN until the migrations are recorded. Never SAFE.</p> : null}
          {draft.migrationsMode === 'sql' ? (
            <div className="uh-rows">
              {draft.migrations.map((m, i) => (
                <div key={i} className="uh-rowbox">
                  <Field label={`File ${i + 1} path`} htmlFor={`${uid}-mig-${i}-path`}>
                    <input
                      id={`${uid}-mig-${i}-path`}
                      value={m.path}
                      onBlur={() => touch(`migrations[${i}].path`)}
                      onChange={(e) => set({ migrations: draft.migrations.map((x, j) => (j === i ? { ...x, path: e.target.value } : x)) })}
                      {...inv(`migrations[${i}].path`)}
                    />
                    <Err path={`migrations[${i}].path`} />
                  </Field>
                  <Field label={`File ${i + 1} SQL`} htmlFor={`${uid}-mig-${i}-sql`}>
                    <textarea
                      id={`${uid}-mig-${i}-sql`}
                      rows={Math.min(10, Math.max(3, m.sql.split('\n').length + 1))}
                      spellCheck={false}
                      className="uh-sql"
                      value={m.sql}
                      onBlur={() => touch(`migrations[${i}].sql`)}
                      onChange={(e) => set({ migrations: draft.migrations.map((x, j) => (j === i ? { ...x, sql: e.target.value } : x)) })}
                      {...inv(`migrations[${i}].sql`)}
                    />
                    <Err path={`migrations[${i}].sql`} />
                  </Field>
                  <button type="button" className="hs-button hs-button--subtle" onClick={() => set({ migrations: draft.migrations.filter((_, j) => j !== i) })}>
                    Remove file {i + 1}
                  </button>
                </div>
              ))}
              <Err path="migrations" k="migrations-list" />
              <button type="button" className="hs-button" onClick={() => set({ migrations: [...draft.migrations, { path: 'db/migrations/', sql: '' }] })}>
                Add a migration file
              </button>
            </div>
          ) : null}

          <ThreeState
            legend="Saved-record formats"
            name={`${uid}-fmt`}
            value={draft.formatsMode}
            onChange={(v) => set({ formatsMode: v })}
            options={[
              { v: 'undeclared', label: 'Not declared' },
              { v: 'none', label: 'None' },
              { v: 'declared', label: 'List formats' },
              { v: 'missing', label: 'Not known (evidence unavailable)' },
            ]}
            hint="The shape of records this build saves and reads back, e.g. order.v2. Saved records stay after a rollback, so the older build must still read them."
          />
          {draft.formatsMode === 'declared' ? (
            <div className="uh-row2">
              <Field label="Reads" htmlFor={`${uid}-reads`} hint="Formats this build can read">
                <input id={`${uid}-reads`} value={draft.reads} placeholder="order.v1, order.v2" onBlur={() => touch('formats.reads')} onChange={(e) => set({ reads: e.target.value })} {...inv('formats.reads')} />
                <Err path="formats.reads" />
              </Field>
              <Field label="Writes" htmlFor={`${uid}-writes`} hint="Formats this build saves">
                <input id={`${uid}-writes`} value={draft.writes} placeholder="order.v2" onBlur={() => touch('formats.writes')} onChange={(e) => set({ writes: e.target.value })} {...inv('formats.writes')} />
                <Err path="formats.writes" />
              </Field>
            </div>
          ) : null}
          {draft.formatsMode === 'missing' ? <p className="uh-note-unknown">Format checks for this deploy will show UNKNOWN. Never SAFE.</p> : null}

          <ThreeState
            legend="Config and environment variables"
            name={`${uid}-cfg`}
            value={draft.configMode}
            onChange={(v) => set({ configMode: v, config: v === 'list' && draft.config.length === 0 ? [{ key: '', change: 'removed', to: '', incompatible: false }] : draft.config })}
            options={[
              { v: 'undeclared', label: 'Not declared' },
              { v: 'none', label: 'None' },
              { v: 'list', label: 'List changes' },
              { v: 'missing', label: 'Not known (evidence unavailable)' },
            ]}
          />
          {draft.configMode === 'missing' ? <p className="uh-note-unknown">Config checks for this deploy will show UNKNOWN. Never SAFE.</p> : null}
          {draft.configMode === 'list' ? (
            <div className="uh-rows">
              {draft.config.map((c, i) => {
                const upd = (p: Partial<Draft['config'][number]>) => set({ config: draft.config.map((x, j) => (j === i ? { ...x, ...p } : x)) });
                return (
                  <div key={i} className="uh-rowbox uh-inline">
                    <Field label="Key" htmlFor={`${uid}-cfg-${i}-key`}>
                      <input id={`${uid}-cfg-${i}-key`} value={c.key} placeholder="TAX_REGION" onBlur={() => touch(`config[${i}].key`)} onChange={(e) => upd({ key: e.target.value })} {...inv(`config[${i}].key`)} />
                      <Err path={`config[${i}].key`} />
                    </Field>
                    <Field label="Change" htmlFor={`${uid}-cfg-${i}-ch`}>
                      <select id={`${uid}-cfg-${i}-ch`} value={c.change} onChange={(e) => upd({ change: e.target.value as ConfigChange['change'] })}>
                        {CONFIG_CHANGES.map((o) => (
                          <option key={o.v} value={o.v}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    </Field>
                    {c.change === 'renamed' ? (
                      <Field label="New name" htmlFor={`${uid}-cfg-${i}-to`}>
                        <input id={`${uid}-cfg-${i}-to`} value={c.to} onBlur={() => touch(`config[${i}].to`)} onChange={(e) => upd({ to: e.target.value })} {...inv(`config[${i}].to`)} />
                        <Err path={`config[${i}].to`} />
                      </Field>
                    ) : null}
                    {c.change === 'changed' ? (
                      <label className="hs-checkbox">
                        <input type="checkbox" checked={c.incompatible} onChange={(e) => upd({ incompatible: e.target.checked })} />
                        Older code can’t understand the new value
                      </label>
                    ) : null}
                    <button type="button" className="hs-button hs-button--subtle" onClick={() => set({ config: draft.config.filter((_, j) => j !== i) })}>
                      Remove{' '}<span className="hs-sr-only">config change {i + 1}</span>
                    </button>
                  </div>
                );
              })}
              <button type="button" className="hs-button" onClick={() => set({ config: [...draft.config, { key: '', change: 'removed', to: '', incompatible: false }] })}>
                Add a config change
              </button>
            </div>
          ) : null}

          <fieldset className="hs-fieldset">
            <legend>Feature flags changed</legend>
            <div className="hs-field__hint">If a flag guards an issue, turning it off can avoid that issue’s reasons without a rollback.</div>
            {draft.flags.map((f, i) => {
              const upd = (p: Partial<Draft['flags'][number]>) => set({ flags: draft.flags.map((x, j) => (j === i ? { ...x, ...p } : x)) });
              return (
                <div key={i} className="uh-rowbox uh-inline">
                  <Field label="Flag key" htmlFor={`${uid}-flag-${i}-key`}>
                    <input id={`${uid}-flag-${i}-key`} value={f.key} onBlur={() => touch(`flags[${i}].key`)} onChange={(e) => upd({ key: e.target.value })} {...inv(`flags[${i}].key`)} />
                    <Err path={`flags[${i}].key`} />
                  </Field>
                  <Field label="State after deploy" htmlFor={`${uid}-flag-${i}-st`}>
                    <select id={`${uid}-flag-${i}-st`} value={f.state} onChange={(e) => upd({ state: e.target.value as 'on' | 'off' })}>
                      <option value="on">On</option>
                      <option value="off">Off</option>
                    </select>
                  </Field>
                  <Field label="Guards issues" htmlFor={`${uid}-flag-${i}-g`}>
                    <input id={`${uid}-flag-${i}-g`} value={f.guards} placeholder="PAY-21" onBlur={() => touch(`flags[${i}].guards`)} onChange={(e) => upd({ guards: e.target.value.toUpperCase() })} {...inv(`flags[${i}].guards`)} />
                    <Err path={`flags[${i}].guards`} />
                  </Field>
                  <button type="button" className="hs-button hs-button--subtle" onClick={() => set({ flags: draft.flags.filter((_, j) => j !== i) })}>
                    Remove{' '}<span className="hs-sr-only">flag {i + 1}</span>
                  </button>
                </div>
              );
            })}
            <button type="button" className="hs-button" onClick={() => set({ flags: [...draft.flags, { key: '', state: 'on', guards: '' }] })}>
              Add a flag
            </button>
          </fieldset>

          <fieldset className="hs-fieldset">
            <legend>Relies on another service’s deploy</legend>
            <div className="hs-field__hint">If this deploy needs another service’s change, rolling that one back first would break this one.</div>
            {draft.dependsOn.map((x, i) => {
              const upd = (p: Partial<Draft['dependsOn'][number]>) => set({ dependsOn: draft.dependsOn.map((y, j) => (j === i ? { ...y, ...p } : y)) });
              return (
                <div key={i} className="uh-rowbox uh-inline">
                  <Field label="Deploy" htmlFor={`${uid}-dep-${i}`}>
                    <select id={`${uid}-dep-${i}`} value={x.deploymentId} onChange={(e) => upd({ deploymentId: e.target.value })} {...inv(`dependsOn[${i}].deploymentId`)}>
                      <option value="">Choose a deploy…</option>
                      {others.map((o) => (
                        <option key={o.id} value={o.id}>
                          {deployLabel(o.id)}
                        </option>
                      ))}
                    </select>
                    <Err path={`dependsOn[${i}].deploymentId`} />
                  </Field>
                  <Field label="Why (optional)" htmlFor={`${uid}-dep-${i}-r`}>
                    <input id={`${uid}-dep-${i}-r`} value={x.reason} placeholder="reads legacy_ref_v2" onChange={(e) => upd({ reason: e.target.value })} />
                  </Field>
                  <button type="button" className="hs-button hs-button--subtle" onClick={() => set({ dependsOn: draft.dependsOn.filter((_, j) => j !== i) })}>
                    Remove{' '}<span className="hs-sr-only">dependency {i + 1}</span>
                  </button>
                </div>
              );
            })}
            <button type="button" className="hs-button" disabled={others.length === 0} onClick={() => set({ dependsOn: [...draft.dependsOn, { deploymentId: '', reason: '' }] })}>
              Add a dependency
            </button>
          </fieldset>

          <fieldset className="hs-fieldset">
            <legend>One-way operations already run</legend>
            <div className="hs-field__hint">Backfills, deleted data, emails sent, partner switches: redeploying code does not reverse them.</div>
            {draft.ops.map((o, i) => {
              const upd = (p: Partial<Draft['ops'][number]>) => set({ ops: draft.ops.map((y, j) => (j === i ? { ...y, ...p } : y)) });
              return (
                <div key={i} className="uh-rowbox uh-inline">
                  <Field label="Short id" htmlFor={`${uid}-op-${i}-id`}>
                    <input id={`${uid}-op-${i}-id`} value={o.id} placeholder="backfill-totals" onBlur={() => touch(`irreversibleOps[${i}].id`)} onChange={(e) => upd({ id: e.target.value })} {...inv(`irreversibleOps[${i}].id`)} />
                    <Err path={`irreversibleOps[${i}].id`} />
                  </Field>
                  <Field label="Kind" htmlFor={`${uid}-op-${i}-k`}>
                    <select id={`${uid}-op-${i}-k`} value={o.kind} onChange={(e) => upd({ kind: e.target.value as IrreversibleOp['kind'] })}>
                      {OP_KINDS.map((k) => (
                        <option key={k.v} value={k.v}>
                          {k.label}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="What was done" htmlFor={`${uid}-op-${i}-d`}>
                    <input id={`${uid}-op-${i}-d`} value={o.description} onBlur={() => touch(`irreversibleOps[${i}].description`)} onChange={(e) => upd({ description: e.target.value })} {...inv(`irreversibleOps[${i}].description`)} />
                    <Err path={`irreversibleOps[${i}].description`} />
                  </Field>
                  <Field label="Owner issue" htmlFor={`${uid}-op-${i}-i`}>
                    <input id={`${uid}-op-${i}-i`} value={o.issueKey} onBlur={() => touch(`irreversibleOps[${i}].issueKey`)} onChange={(e) => upd({ issueKey: e.target.value.toUpperCase() })} {...inv(`irreversibleOps[${i}].issueKey`)} />
                    <Err path={`irreversibleOps[${i}].issueKey`} />
                  </Field>
                  <button type="button" className="hs-button hs-button--subtle" onClick={() => set({ ops: draft.ops.filter((_, j) => j !== i) })}>
                    Remove{' '}<span className="hs-sr-only">operation {i + 1}</span>
                  </button>
                </div>
              );
            })}
            <button type="button" className="hs-button" onClick={() => set({ ops: [...draft.ops, { id: '', kind: 'data-backfill', description: '', issueKey: '' }] })}>
              Add a one-way operation
            </button>
          </fieldset>

          {submitted && issues.length ? (
            <div className="hs-callout hs-callout--error" role="alert">
              <p className="hs-callout__title">
                <span aria-hidden="true">✕ </span>Fix {plural(issues.length, 'field')} before saving.
              </p>
              <ul className="hs-plain-list">
                {issues.slice(0, 8).map((i, n) => (
                  <li key={n}>{i.message}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {error && error.code !== 'INVALID' ? (
            <div className="hs-callout hs-callout--error" role="alert">
              <p>
                <span aria-hidden="true">✕ </span>
                {errorText(error)}
              </p>
            </div>
          ) : null}
          <div className="hs-action__buttons uh-record__actions">
            <button type="submit" className="hs-button hs-button--primary" disabled={busy}>
              {busy ? 'Saving…' : editing ? `Save ${deployLabel(id)}` : `Record ${deployLabel(id)}`}
            </button>
            <button type="button" className="hs-button" onClick={onCancel}>
              Cancel
            </button>
            {editing ? (
              confirmDelete ? (
                <span className="uh-confirm" role="group" aria-label="Confirm delete">
                  Delete {deployLabel(editing.id)} from the deploy list? Verdicts that depend on it change.
                  <button type="button" className="hs-button hs-button--danger" disabled={busy} onClick={() => void remove()}>
                    Delete
                  </button>
                  <button type="button" className="hs-button" onClick={() => setConfirmDelete(false)}>
                    Keep it
                  </button>
                </span>
              ) : (
                <button type="button" className="hs-button hs-button--subtle" onClick={() => setConfirmDelete(true)}>
                  Delete this deploy…
                </button>
              )
            ) : null}
          </div>
        </form>
        <PreviewPanel preview={preview} id={id} service={draft.service.trim()} />
      </div>
    </section>
  );
}

type PreviewState =
  | { kind: 'unavailable' }
  | { kind: 'invalid' }
  | { kind: 'error'; message: string }
  | { kind: 'ok'; p: ReturnType<typeof computePreview>; dep: Deployment };

function PreviewPanel({ preview, id, service }: { preview: PreviewState; id: string; service: string }) {
  const uid = useId();
  let body: ReactNode;
  let announce = '';
  if (preview.kind === 'unavailable') body = <p className="hs-muted">Preview unavailable: the verdict engine didn’t load. You can still save; the server checks everything.</p>;
  else if (preview.kind === 'invalid') body = <p className="hs-muted">Complete the highlighted fields to see the preview.</p>;
  else if (preview.kind === 'error') body = <p className="hs-muted">Preview failed: {preview.message}</p>;
  else {
    const { p } = preview;
    const hb = p.horizonsBefore[service];
    const ha = p.horizonsAfter[service];
    const before = p.undoBefore;
    const gone = before ? before.reasons.filter((r) => !p.undo!.reasons.includes(r)) : [];
    const added = before ? p.undo!.reasons.filter((r) => !before.reasons.includes(r)) : p.undo!.reasons;
    const kept = before ? p.undo!.reasons.filter((r) => before.reasons.includes(r)) : [];
    announce = `Preview: undoing ${deployLabel(id)} would be ${p.undo!.verdict}${before && before.verdict !== p.undo!.verdict ? `, was ${before.verdict}` : ''}.`;
    body = (
      <>
        <p className="uh-preview__line">
          Undo {deployLabel(id)}: <VerdictChip verdict={p.undo!.verdict} />
          {before && before.verdict !== p.undo!.verdict ? (
            <span className="hs-muted">
              {' '}
              (now <VerdictChip verdict={before.verdict} size="sm" />)
            </span>
          ) : before ? (
            <span className="hs-muted"> (unchanged)</span>
          ) : (
            <span className="hs-muted"> (new deploy)</span>
          )}
        </p>
        {gone.length || added.length || kept.length ? (
          <ul className="uh-preview__reasons">
            {gone.map((r) => (
              <li key={`g${r}`} className="uh-preview__gone">
                <span className="uh-tag uh-tag--gone">Goes away</span> <del>{r}</del>
              </li>
            ))}
            {added.map((r) => (
              <li key={`a${r}`}>
                <span className="uh-tag uh-tag--new">{before ? 'New' : 'Reason'}</span> {r}
              </li>
            ))}
            {kept.map((r) => (
              <li key={`k${r}`}>
                <span className="uh-tag">Stays</span> {r}
              </li>
            ))}
          </ul>
        ) : null}
        {ha ? (
          <div className="uh-preview__horizon">
            <p className="uh-preview__sub">{service} undo horizon</p>
            {hb && horizonSentence(hb).text !== horizonSentence(ha).text ? (
              <p>
                <del className="hs-muted">↶ {horizonSentence(hb).text}</del>
                <br />↶ {horizonSentence(ha).text}
              </p>
            ) : (
              <p>↶ {horizonSentence(ha).text} (unchanged)</p>
            )}
          </div>
        ) : null}
        <p className="uh-preview__sub">Other deploys whose verdict changes</p>
        {p.changes.length === 0 ? (
          <p className="hs-muted">None.</p>
        ) : (
          <ul className="uh-preview__changes">
            {p.changes.map((c) => (
              <li key={c.deploymentId}>
                Undo {deployLabel(c.deploymentId)}: {c.before ? <VerdictChip verdict={c.before} size="sm" /> : '—'} <span aria-label="becomes">→</span> {c.after ? <VerdictChip verdict={c.after} size="sm" /> : '—'}
              </li>
            ))}
          </ul>
        )}
        <p className="hs-muted uh-preview__note">Nothing is saved until you press Record or Save.</p>
      </>
    );
  }
  return (
    <aside className="uh-preview" aria-labelledby={`${uid}-h`}>
      <h3 id={`${uid}-h`}>How the verdicts would change</h3>
      <p role="status" aria-live="polite" className="hs-sr-only">
        {announce}
      </p>
      {body}
    </aside>
  );
}
