// Typed wrappers for the Jira REST endpoints Undo Horizon uses. Input that reaches a path is validated first.
import { route } from '@forge/api';
import { Actor, jira, jiraOk, JiraError } from './client';

export const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{0,254}-[1-9][0-9]{0,9}$/;
export const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{0,254}$/;
export const NUMERIC_ID_RE = /^[1-9][0-9]{0,18}$/;

export function assertIssueKey(key: unknown): string {
  if (typeof key !== 'string' || !ISSUE_KEY_RE.test(key)) throw new JiraError(400, 'validate issue key');
  return key;
}
export function assertNumericId(id: unknown, what = 'id'): string {
  const s = typeof id === 'number' ? String(id) : id;
  if (typeof s !== 'string' || !NUMERIC_ID_RE.test(s)) throw new JiraError(400, `validate ${what}`);
  return s;
}

export interface UserRef {
  accountId: string;
  displayName: string;
}

export function toUserRef(u: any): UserRef | null {
  return u && typeof u.accountId === 'string' ? { accountId: u.accountId, displayName: String(u.displayName ?? '') } : null;
}

export interface IssueBasics {
  id: string;
  key: string;
  projectId: string;
  summary: string;
  status: string;
  updated: string;
  labels: string[];
  assignee: UserRef | null;
}

function toBasics(raw: any): IssueBasics {
  const f = raw?.fields ?? {};
  return {
    id: String(raw.id),
    key: String(raw.key),
    projectId: String(f.project?.id ?? ''),
    summary: typeof f.summary === 'string' ? f.summary : '',
    status: typeof f.status?.name === 'string' ? f.status.name : '',
    updated: typeof f.updated === 'string' ? f.updated : '',
    labels: Array.isArray(f.labels) ? f.labels.map(String) : [],
    assignee: toUserRef(f.assignee),
  };
}

/** Returns null on 401/403/404 (not visible to the actor; indistinguishable by design). */
export async function getIssue(actor: Actor, key: string): Promise<IssueBasics | null> {
  assertIssueKey(key);
  const fields = 'summary,status,assignee,updated,project,labels';
  const res = await jira(actor, route`/rest/api/3/issue/${key}?fields=${fields}`);
  if (res.status === 404 || res.status === 403 || res.status === 401) return null;
  if (!res.ok) throw new JiraError(res.status, 'get issue');
  return toBasics(res.body);
}

export interface ProjectInfo {
  id: string;
  key: string;
  name: string;
  /** software | business | service_desk (used in the project page URL). */
  projectTypeKey: string;
}

export async function getProject(actor: Actor, keyOrId: string): Promise<ProjectInfo | null> {
  if (!PROJECT_KEY_RE.test(keyOrId) && !NUMERIC_ID_RE.test(keyOrId)) return null;
  const res = await jira(actor, route`/rest/api/3/project/${keyOrId}`);
  if (res.status === 404 || res.status === 403 || res.status === 401) return null;
  if (!res.ok) throw new JiraError(res.status, 'get project');
  const b = res.body ?? {};
  return {
    id: String(b.id),
    key: String(b.key),
    name: String(b.name ?? ''),
    projectTypeKey: typeof b.projectTypeKey === 'string' && /^[a-z_]{1,30}$/.test(b.projectTypeKey) ? b.projectTypeKey : 'software',
  };
}

export type ProjectPermission =
  | 'BROWSE_PROJECTS'
  | 'ADMINISTER_PROJECTS'
  | 'ADMINISTER'
  | 'CREATE_ISSUES'
  | 'DELETE_ISSUES'
  | 'ADD_COMMENTS';

/** The calling user's permissions (asUser), in a project or on an issue. A failed call means "no permission". */
export async function myPermissions(
  scope: { projectId?: string; projectKey?: string; issueKey?: string },
  perms: ProjectPermission[],
): Promise<Record<string, boolean>> {
  const list = perms.join(',');
  let path;
  if (scope.issueKey) path = route`/rest/api/3/mypermissions?issueKey=${assertIssueKey(scope.issueKey)}&permissions=${list}`;
  else if (scope.projectId) path = route`/rest/api/3/mypermissions?projectId=${assertNumericId(scope.projectId, 'project id')}&permissions=${list}`;
  else if (scope.projectKey && PROJECT_KEY_RE.test(scope.projectKey)) path = route`/rest/api/3/mypermissions?projectKey=${scope.projectKey}&permissions=${list}`;
  else throw new JiraError(400, 'validate permission scope');
  const res = await jira<any>('user', path);
  const out: Record<string, boolean> = {};
  for (const p of perms) out[p] = res.ok && res.body?.permissions?.[p]?.havePermission === true;
  return out;
}

export function adminOk(perms: Record<string, boolean>): boolean {
  return perms.ADMINISTER_PROJECTS === true || perms.ADMINISTER === true;
}


export interface VersionInfo {
  id: string;
  name: string;
  projectId: string;
}

function toVersion(v: any): VersionInfo {
  return { id: String(v.id), name: String(v.name ?? ''), projectId: String(v.projectId ?? '') };
}

export async function listProjectVersions(actor: Actor, projectId: string): Promise<VersionInfo[]> {
  assertNumericId(projectId, 'project id');
  const body = await jiraOk<any[]>(actor, route`/rest/api/3/project/${projectId}/versions`, 'list versions');
  return (Array.isArray(body) ? body : []).map(toVersion);
}

export async function createVersion(actor: Actor, projectId: string, name: string, description: string): Promise<VersionInfo> {
  const body = await jiraOk<any>(actor, route`/rest/api/3/version`, 'create version', {
    method: 'POST',
    json: { name, description, projectId: Number(assertNumericId(projectId, 'project id')), released: false },
  });
  return toVersion(body);
}

/** True if deleted or already gone. */
export async function deleteVersion(actor: Actor, versionId: string): Promise<boolean> {
  const res = await jira(actor, route`/rest/api/3/version/${assertNumericId(versionId, 'version id')}`, { method: 'DELETE' });
  return res.ok || res.status === 404;
}

export async function pickIssueTypeId(actor: Actor, projectId: string): Promise<string> {
  const body = await jiraOk<any>(
    actor,
    route`/rest/api/3/issue/createmeta/${assertNumericId(projectId, 'project id')}/issuetypes?maxResults=50`,
    'list issue types',
  );
  const types: any[] = body?.issueTypes ?? body?.values ?? [];
  const usable = types.filter((t) => !t.subtask);
  const task = usable.find((t) => String(t.name).toLowerCase() === 'task') ?? usable[0];
  if (!task) throw new JiraError(400, 'find a non-subtask issue type');
  return String(task.id);
}

export async function createIssue(
  actor: Actor,
  fields: { projectId: string; issueTypeId: string; summary: string; description?: unknown; labels: string[]; fixVersionId: string },
): Promise<{ id: string; key: string }> {
  const json: any = {
    fields: {
      project: { id: fields.projectId },
      issuetype: { id: fields.issueTypeId },
      summary: fields.summary,
      labels: fields.labels,
      fixVersions: [{ id: fields.fixVersionId }],
    },
  };
  if (fields.description) json.fields.description = fields.description;
  const body = await jiraOk<any>(actor, route`/rest/api/3/issue`, 'create issue', { method: 'POST', json });
  return { id: String(body.id), key: String(body.key) };
}

export async function deleteIssue(actor: Actor, key: string): Promise<boolean> {
  const res = await jira(actor, route`/rest/api/3/issue/${assertIssueKey(key)}`, { method: 'DELETE' });
  return res.ok || res.status === 404;
}

export async function addComment(actor: Actor, key: string, adf: unknown): Promise<{ id: string }> {
  const body = await jiraOk<any>(actor, route`/rest/api/3/issue/${assertIssueKey(key)}/comment`, 'add comment', {
    method: 'POST',
    json: { body: adf },
  });
  return { id: String(body.id) };
}
