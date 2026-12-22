import { useId, useState } from 'react';
import type { Deployment } from '@engine/types';
import type { ApiError, AppContext, CiToken } from '../api';
import { errorText } from '../components/common';
import { useHost, useSingleFlight } from '../hooks';
import { deployLabel, shortTime } from '../model';
import { ciBody } from './draft';

const EXAMPLE: Deployment = {
  id: 'checkout#1434',
  service: 'checkout',
  seq: 1434,
  environment: 'production',
  deployedAt: '2026-12-21T09:30:00+00:00',
  issueKeys: ['PAY-21'],
  commitRange: { from: 'a1b2c3d', to: 'e4f5a6b' },
  migrations: [{ path: 'db/migrations/0043_add_refund_hint.sql', sql: 'ALTER TABLE orders ADD COLUMN refund_hint text NULL;\n' }],
  formats: { reads: ['order.v1', 'order.v2'], writes: ['order.v2'] },
  config: [],
  flags: [],
  dependsOn: [],
  source: 'ci',
};

export function withProject(url: string, projectKey: string): string {
  try {
    const u = new URL(url);
    if (!u.searchParams.has('project')) u.searchParams.set('project', projectKey);
    return u.toString();
  } catch {
    return url;
  }
}

/** The curl command CI runs after each production deploy. The token is read from an env var, never inlined. */
export function curlFor(url: string, dep: Deployment): string {
  const json = JSON.stringify(ciBody(dep), null, 2);
  return [`curl -sS -X POST '${url}' \\`, `  -H "Authorization: Bearer $UNDO_HORIZON_TOKEN" \\`, `  -H 'Content-Type: application/json' \\`, `  --data-binary @- <<'JSON'`, json, 'JSON'].join('\n');
}

export function CiSetup({ ctx, draft, onTokenRotated }: { ctx: AppContext; draft: Deployment | null; onTokenRotated: () => void }) {
  const { api } = useHost();
  const id = useId();
  const [confirm, setConfirm] = useState(false);
  const [token, setToken] = useState<CiToken | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [copied, setCopied] = useState('');
  const [busy, runOnce] = useSingleFlight();

  if (!ctx.isProjectAdmin) {
    return (
      <section aria-labelledby={`${id}-h`}>
        <h2 id={`${id}-h`}>Connect CI</h2>
        <p className="hs-lede">CI can record each production deploy automatically, including the migration SQL it ran. Only a project admin can create the CI token. Ask an admin of {ctx.projectKey} to open this tab.</p>
        <p>Until then, anyone who can browse the project can record deploys by hand in “Record deployment”.</p>
      </section>
    );
  }

  const url = withProject(token?.webtriggerUrl ?? ctx.webtriggerUrl ?? 'https://<your-webtrigger-url>', ctx.projectKey);
  const curl = curlFor(url, draft ?? EXAMPLE);

  async function rotate() {
    await runOnce(async () => {
      setError(null);
      const r = await api.rotateCiToken();
      if (!r.ok) return setError(r.error);
      setToken(r.data);
      setConfirm(false);
      onTokenRotated();
    });
  }
  async function copy(text: string, what: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(`${what} copied.`);
    } catch {
      setCopied(`Couldn’t copy automatically. Select the ${what.toLowerCase()} and copy it.`);
    }
  }

  return (
    <section aria-labelledby={`${id}-h`} className="uh-ci">
      <h2 id={`${id}-h`}>Connect CI</h2>
      <p className="hs-lede">After each production deploy, CI posts what shipped: the migration files it ran, formats, config, flags and dependencies. Undo Horizon validates it and adds it to {ctx.projectKey}’s deploy list. Nothing leaves Atlassian.</p>
      <h3>1. Web trigger URL</h3>
      <p>
        <code className="hs-break" data-testid="ci-url">
          {url}
        </code>{' '}
        <button type="button" className="hs-link-button" onClick={() => void copy(url, 'URL')}>
          Copy URL
        </button>
      </p>
      <h3>2. Token</h3>
      {token ? (
        <div className="hs-callout hs-callout--warning" data-testid="ci-token">
          <p className="hs-callout__title">Copy this token now. It is shown only once.</p>
          <p>
            <code className="hs-break">{token.token}</code>{' '}
            <button type="button" className="hs-link-button" onClick={() => void copy(token.token, 'Token')}>
              Copy token
            </button>
          </p>
          <p>Store it as the CI secret <code>UNDO_HORIZON_TOKEN</code>. Undo Horizon keeps only a hash, so it can’t show it again.</p>
        </div>
      ) : (
        <p>{ctx.ciTokenConfigured ? 'A token exists. Rotating it creates a new one and the old one stops working immediately.' : 'No token yet. Create one, then store it as a CI secret.'}</p>
      )}
      {confirm ? (
        <div className="hs-action" role="group" aria-labelledby={`${id}-c`}>
          <p id={`${id}-c`} className="hs-action__title">
            {ctx.ciTokenConfigured || token ? 'Replace the CI token? Pipelines using the old one get 401 until updated.' : 'Create a CI token for this project?'}
          </p>
          <div className="hs-action__buttons">
            <button type="button" className="hs-button hs-button--primary" disabled={busy} onClick={() => void rotate()}>
              {busy ? 'Creating…' : ctx.ciTokenConfigured || token ? 'Rotate token' : 'Create token'}
            </button>
            <button type="button" className="hs-button" onClick={() => setConfirm(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className="hs-button" onClick={() => setConfirm(true)}>
          {ctx.ciTokenConfigured || token ? 'Rotate token…' : 'Create token…'}
        </button>
      )}
      <h3>3. Last delivery from CI</h3>
      {ctx.ciLastDelivery ? (
        <div className={`hs-callout ${/^(2|ok|recorded|created)/i.test(ctx.ciLastDelivery.outcome) ? 'hs-callout--info' : 'hs-callout--warning'}`} data-testid="ci-last">
          <p>
            <strong>{ctx.ciLastDelivery.outcome}</strong> at {shortTime(ctx.ciLastDelivery.at)}
            {ctx.ciLastDelivery.deploymentId ? <> · {deployLabel(ctx.ciLastDelivery.deploymentId)}</> : null}
            {ctx.ciLastDelivery.revision !== undefined ? <> · deploy list revision {ctx.ciLastDelivery.revision}</> : null}
          </p>
          {ctx.ciLastDelivery.issues?.length ? (
            <ul className="hs-plain-list">
              {ctx.ciLastDelivery.issues.map((i, n) => (
                <li key={n}>
                  <code>{i.path}</code>: {i.message}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : (
        <p className="hs-muted">Nothing received yet. The web trigger answers CI with a short fixed status; the details of each delivery show up here.</p>
      )}
      <h3>4. Add this step after your deploy job</h3>
      <p className="hs-muted">{draft ? 'Generated from the deploy in the Record deployment form.' : 'An example deploy. Fill in the Record deployment form and this command follows it.'} The web trigger replies with a short status; see “Last delivery” above for what was recorded or why it was refused.</p>
      <pre className="uh-code" data-testid="ci-curl">
        <code>{curl}</code>
      </pre>
      <button type="button" className="hs-button" onClick={() => void copy(curl, 'Command')}>
        Copy command
      </button>
      {error ? (
        <div className="hs-callout hs-callout--error" role="alert">
          <p>
            <span aria-hidden="true">✕ </span>
            {errorText(error)}
          </p>
        </div>
      ) : null}
      <p role="status" className="hs-muted">
        {copied}
      </p>
    </section>
  );
}
