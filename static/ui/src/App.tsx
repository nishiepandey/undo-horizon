import { HostContext } from './hooks';
import type { Host } from './host';
import { IssuePanel } from './surfaces/IssuePanel';
import { ProjectPage } from './surfaces/ProjectPage';

/** One build, two Jira surfaces, routed by the Forge extension type. */
export function App({ host }: { host: Host }) {
  const s = host.surface;
  return (
    <HostContext.Provider value={host}>
      {s.kind === 'project' ? (
        <ProjectPage />
      ) : s.kind === 'issue' ? (
        <IssuePanel issueKey={s.issueKey} />
      ) : (
        <p className="hs-callout hs-callout--error" role="alert">
          Undo Horizon can’t run here ({s.type || 'unknown location'}). Open it from a project page or an issue.
        </p>
      )}
    </HostContext.Provider>
  );
}
