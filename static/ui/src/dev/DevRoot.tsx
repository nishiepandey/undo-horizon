// DEV HARNESS ONLY: runs the UI outside Jira against mockBackend + the engine.
// URL params: surface=project|issue, issue=PAY-202, theme=light|dark, world=sample|fresh,
// chrome=0 (hide this bar for clean captures), admin=0, latency=<ms>.
import { useEffect, useMemo, useState } from 'react';
import { createApi } from '../api';
import { App } from '../App';
import { loadEngine, type LoadedEngine } from '../engine';
import type { Host, Surface } from '../host';
import { createMockBackend, type MockBackend, type WorldKind } from './mockBackend';
import './dev.css';

type SurfaceKey = 'project' | 'issue';

function param(name: string): string | null {
  return new URLSearchParams(window.location.search).get(name);
}
function setParam(name: string, value: string) {
  const u = new URL(window.location.href);
  u.searchParams.set(name, value);
  window.history.replaceState(null, '', u);
}

export function DevRoot() {
  const [loaded, setLoaded] = useState<LoadedEngine | null>(null);
  useEffect(() => {
    void loadEngine().then(setLoaded);
  }, []);
  if (!loaded) return <p className="dev-loading">Loading engine…</p>;
  if (!loaded.engine) return <p className="dev-loading">Engine unavailable: {loaded.loadError}</p>;
  return <Harness loaded={loaded} />;
}

function Harness({ loaded }: { loaded: LoadedEngine }) {
  const [surface, setSurface] = useState<SurfaceKey>(param('surface') === 'issue' ? 'issue' : 'project');
  const [issueKey, setIssueKey] = useState(param('issue') || 'PAY-202');
  const [theme, setTheme] = useState<'light' | 'dark'>(param('theme') === 'dark' ? 'dark' : 'light');
  const [world, setWorld] = useState<WorldKind>(param('world') === 'fresh' ? 'fresh' : 'sample');
  const [chrome, setChrome] = useState(param('chrome') !== '0');
  const [admin, setAdmin] = useState(param('admin') !== '0');
  const [generation, setGeneration] = useState(0);
  const [note, setNote] = useState('');
  const latency = Number(param('latency') ?? 200);

  const backend: MockBackend = useMemo(
    () => createMockBackend(loaded.engine!, world, { latencyMs: Number.isFinite(latency) ? latency : 200 }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [loaded, world, generation],
  );
  useEffect(() => backend.setAdmin(admin), [backend, admin]);
  useEffect(() => {
    document.documentElement.setAttribute('data-color-mode', theme);
    document.documentElement.style.colorScheme = theme;
    setParam('theme', theme);
  }, [theme]);
  useEffect(() => setParam('surface', surface), [surface]);
  useEffect(() => setParam('issue', issueKey), [issueKey]);
  useEffect(() => setParam('world', world), [world]);

  const surfaceObj: Surface = surface === 'issue' ? { kind: 'issue', issueKey } : { kind: 'project' };
  const host: Host = useMemo(
    () => ({
      api: createApi((name, payload) => backend.invoke(name, payload)),
      surface: surfaceObj,
      openPath(path) {
        const m = /^\/browse\/([A-Z][A-Z0-9]*-\d+)/.exec(decodeURIComponent(path));
        if (m) {
          setIssueKey(m[1]!);
          setSurface('issue');
          setNote(`Opened ${m[1]} (in Jira this opens the issue in a new tab).`);
        }
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [backend, surface, issueKey],
  );
  const keys = backend.issueKeys();
  const engineNote = loaded.kind === 'engine' ? 'Engine: real (app/src/engine)' : `Engine: DEV_ENGINE_STUB for ${loaded.missing.join(', ')}`;

  return (
    <>
      {chrome ? (
        <aside className="dev-bar" aria-label="Developer harness (not part of the app)">
          <strong className="dev-bar__title">Dev harness · not in Forge</strong>
          <span className={loaded.kind === 'engine' ? 'dev-ok' : 'dev-warn'}>{engineNote}</span>
          <label>
            Surface{' '}
            <select value={surface} onChange={(e) => setSurface(e.target.value as SurfaceKey)}>
              <option value="project">Project page</option>
              <option value="issue">Issue panel</option>
            </select>
          </label>
          {surface === 'issue' ? (
            <label>
              Issue{' '}
              <select value={issueKey} onChange={(e) => setIssueKey(e.target.value)}>
                {keys.map((k) => (
                  <option key={k}>{k}</option>
                ))}
              </select>
            </label>
          ) : null}
          <label>
            Theme{' '}
            <select value={theme} onChange={(e) => setTheme(e.target.value as 'light' | 'dark')}>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
          </label>
          <label>
            World{' '}
            <select
              value={world}
              onChange={(e) => {
                setWorld(e.target.value as WorldKind);
                setGeneration((g) => g + 1);
              }}
            >
              <option value="sample">Sample created</option>
              <option value="fresh">Fresh site</option>
            </select>
          </label>
          <label>
            <input type="checkbox" checked={admin} onChange={(e) => setAdmin(e.target.checked)} /> Project admin
          </label>
          <button type="button" onClick={() => setGeneration((g) => g + 1)}>
            Reset world
          </button>
          <span className="dev-group">
            Faults:
            <button type="button" onClick={() => ((backend.faults.failNext = true), setNote('Next call will fail.'))}>
              Fail next call
            </button>
            <button type="button" onClick={() => ((backend.faults.staleNext = true), setNote('Next deploy save will conflict.'))}>
              Next save conflicts
            </button>
            <button type="button" onClick={() => (backend.otherUserEdit('sample'), setNote('Another user saved a sample deploy. Pick a chip to see the stale banner.'))}>
              Other user edits sample
            </button>
            <button type="button" onClick={() => (backend.touchIssue(issueKey), setNote(`${issueKey} edited in Jira; posting a previewed decision now returns STALE_ISSUE.`))}>
              Edit {issueKey} in Jira
            </button>
            <button
              type="button"
              onClick={() => {
                backend.faults.hiddenIssueKey = backend.faults.hiddenIssueKey ? null : 'PAY-203';
                setNote(backend.faults.hiddenIssueKey ? 'PAY-203 is now hidden from you (pick a chip again).' : 'PAY-203 visible again.');
              }}
            >
              Toggle 403 on PAY-203
            </button>
          </span>
          <button type="button" onClick={() => setChrome(false)}>
            Hide bar
          </button>
          <span role="status" className="dev-note">
            {note}
          </span>
        </aside>
      ) : null}
      <div className={`dev-frame dev-frame--${surface}`}>
        {surface === 'issue' ? <div className="dev-frame__label">Issue {issueKey} · Undo Horizon panel</div> : null}
        <App key={`${generation}-${world}-${surface}-${issueKey}-${admin}`} host={host} />
      </div>
    </>
  );
}
