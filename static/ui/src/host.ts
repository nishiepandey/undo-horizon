// Everything the UI needs from its host besides resolvers: which surface it is on, and navigation.
// Forge (forgeHost.ts) and the dev harness (dev/DevRoot.tsx) both implement it.
import type { Api } from './api';

export type Surface = { kind: 'project' } | { kind: 'issue'; issueKey: string } | { kind: 'unknown'; type: string };

export interface Host {
  api: Api;
  surface: Surface;
  /** Opens a Jira-relative path, e.g. "/browse/PAY-1", in a new tab. */
  openPath(path: string): void;
}

/** Maps a Forge `view.getContext().extension` object onto a surface. */
export function surfaceFromExtension(extension: Record<string, unknown> | undefined): Surface {
  const type = typeof extension?.type === 'string' ? extension.type : '';
  if (type === 'jira:projectPage') return { kind: 'project' };
  if (type === 'jira:issuePanel') {
    const issue = extension?.issue as { key?: unknown } | undefined;
    const issueKey = typeof issue?.key === 'string' ? issue.key : '';
    return issueKey ? { kind: 'issue', issueKey } : { kind: 'unknown', type };
  }
  return { kind: 'unknown', type };
}
