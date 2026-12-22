// In-memory fakes for @forge/kvs and @forge/api (module-boundary mocks for unit tests).
// calls, with per-actor visibility. The KVS fake enforces the documented limits we rely on: batch <= 25 keys and NO
// duplicate keys in a batch (the whole batch fails), <= 25 ops per transaction, each key once per transaction.

// ---------------- KVS ----------------

type Cond = { property: string; condition: string; values: unknown[] };

export class Filter {
  private items: Cond[] = [];
  and(property: string, c: { condition: string; values: unknown[] }) {
    this.items.push({ property, ...c });
    return this;
  }
  or(property: string, c: { condition: string; values: unknown[] }) {
    this.items.push({ property, ...c });
    return this;
  }
  filters() {
    return this.items;
  }
}

const cond = (condition: string) => (...values: unknown[]) => ({ condition, values: values.length ? values : [true] });
export const FilterConditions = {
  equalTo: cond('EQUAL_TO'),
  notEqualTo: cond('NOT_EQUAL_TO'),
  exists: cond('EXISTS'),
  notExists: cond('NOT_EXISTS'),
  beginsWith: cond('BEGINS_WITH'),
  greaterThanEqualTo: cond('GREATER_THAN_EQUAL_TO'),
};
export const WhereConditions = FilterConditions;

function check(row: any, c: Cond): boolean {
  const v = row?.[c.property];
  switch (c.condition) {
    case 'EQUAL_TO':
      return row !== undefined && v === c.values[0];
    case 'NOT_EXISTS':
      return row === undefined || v === undefined;
    case 'EXISTS':
      return row !== undefined && v !== undefined;
    default:
      throw new Error(`fake kvs: unsupported condition ${c.condition}`);
  }
}

const clone = <T>(x: T): T => (x === undefined ? x : JSON.parse(JSON.stringify(x)));

function assertBatch(items: { key: string; entityName?: string }[]) {
  if (items.length > 25) throw new Error('fake kvs: batch too large');
  const ids = items.map((i) => `${i.entityName ?? ''}\u0000${i.key}`);
  if (new Set(ids).size !== ids.length) throw new Error('fake kvs: duplicate keys in batch');
}

export class FakeKvs {
  plain = new Map<string, any>();
  secrets = new Map<string, any>();
  entities = new Map<string, Map<string, any>>();
  /** Throw on any read/write of a key matching this predicate (fault injection). */
  failOn: ((key: string) => boolean) | null = null;
  /** Make transactions with notExists conditions throw (simulates the platform rejecting them). */
  rejectNotExists = false;
  /** Called before a transaction executes (lets a test commit a concurrent write = lost race). */
  beforeExecute: (() => void) | null = null;
  batchSizes: number[] = [];
  /**
   * BEFORE the last write, and decrements the counter. Separate counters for entity and plain reads.
   */
  lagEntityReads = 0;
  lagPlainReads = 0;
  prev = new Map<string, any>();

  private remember(ns: string, key: string, before: any) {
    this.prev.set(`${ns}\u0000${key}`, clone(before));
  }
  private lagged(ns: string, key: string, current: any): any {
    const id = `${ns}\u0000${key}`;
    if (ns === '' ? this.lagPlainReads > 0 : this.lagEntityReads > 0) {
      if (this.prev.has(id)) {
        if (ns === '') this.lagPlainReads--;
        else this.lagEntityReads--;
        return clone(this.prev.get(id));
      }
    }
    return clone(current);
  }

  private guard(key: string) {
    if (this.failOn?.(key)) throw new Error('fake kvs failure');
  }
  ent(name: string) {
    let m = this.entities.get(name);
    if (!m) this.entities.set(name, (m = new Map()));
    return m;
  }
  async get(key: string) {
    this.guard(key);
    return this.lagged('', key, this.plain.get(key));
  }
  async set(key: string, value: any, opts?: { keyPolicy?: string }) {
    this.guard(key);
    if (opts?.keyPolicy === 'FAIL_IF_EXISTS' && this.plain.has(key)) throw Object.assign(new Error('KEY_ALREADY_EXISTS'), { code: 'KEY_ALREADY_EXISTS' });
    this.remember('', key, this.plain.get(key));
    this.plain.set(key, clone(value));
  }
  async delete(key: string) {
    this.guard(key);
    this.plain.delete(key);
  }
  async getSecret(key: string) {
    this.guard(key);
    return clone(this.secrets.get(key));
  }
  async setSecret(key: string, value: any) {
    this.guard(key);
    this.secrets.set(key, clone(value));
  }
  async batchGet(items: { key: string; entityName?: string }[]) {
    assertBatch(items);
    this.batchSizes.push(items.length);
    const successfulKeys: any[] = [];
    for (const i of items) {
      this.guard(i.key);
      const v = i.entityName ? this.ent(i.entityName).get(i.key) : this.plain.get(i.key);
      if (v !== undefined) successfulKeys.push({ key: i.key, entityName: i.entityName, value: clone(v) });
    }
    return { successfulKeys, failedKeys: [] };
  }
  async batchSet(items: { key: string; value: any; entityName?: string }[]) {
    assertBatch(items);
    this.batchSizes.push(items.length);
    for (const i of items) {
      this.guard(i.key);
      if (i.entityName) this.ent(i.entityName).set(i.key, clone(i.value));
      else this.plain.set(i.key, clone(i.value));
    }
    return { successfulKeys: items.map((i) => ({ key: i.key })), failedKeys: [] };
  }
  async batchDelete(items: { key: string; entityName?: string }[]) {
    assertBatch(items);
    for (const i of items) {
      if (i.entityName) this.ent(i.entityName).delete(i.key);
      else this.plain.delete(i.key);
    }
    return { successfulKeys: items.map((i) => ({ key: i.key })), failedKeys: [] };
  }
  entity(name: string) {
    const self = this;
    const m = this.ent(name);
    return {
      async get(key: string) {
        self.guard(key);
        return self.lagged(name, key, m.get(key));
      },
      async set(key: string, value: any, opts?: { keyPolicy?: string }) {
        self.guard(key);
        if (opts?.keyPolicy === 'FAIL_IF_EXISTS' && m.has(key)) throw new Error('KEY_ALREADY_EXISTS');
        self.remember(name, key, m.get(key));
        m.set(key, clone(value));
      },
      async delete(key: string) {
        m.delete(key);
      },
    };
  }
  transact() {
    const self = this;
    const ops: { key: string; value?: any; entityName?: string; conditions?: Filter }[] = [];
    const t = {
      set(key: string, value: any, entity?: { entityName: string; conditions?: Filter }) {
        ops.push({ key, value, entityName: entity?.entityName, conditions: entity?.conditions });
        return t;
      },
      async execute() {
        if (ops.length > 25) throw new Error('fake kvs: too many ops');
        assertBatch(ops);
        self.beforeExecute?.();
        for (const op of ops) {
          self.guard(op.key);
          const store = op.entityName ? self.ent(op.entityName) : self.plain;
          const row = store.get(op.key);
          for (const c of op.conditions?.filters() ?? []) {
            if (c.condition === 'NOT_EXISTS' && self.rejectNotExists) throw new Error('INVALID_CONDITION');
            if (!check(row, c)) throw new Error('CONDITION_CHECK_FAILED');
          }
        }
        for (const op of ops) {
          const store = op.entityName ? self.ent(op.entityName) : self.plain;
          self.remember(op.entityName ?? '', op.key, store.get(op.key));
          store.set(op.key, clone(op.value));
        }
      },
    };
    return t;
  }
}

// ---------------- Jira ----------------

export interface FakeIssue {
  id: string;
  key: string;
  projectId: string;
  summary: string;
  description: any;
  labels: string[];
  fixVersions: string[];
  status: string;
  updated: string;
  assignee: { accountId: string; displayName: string } | null;
  comments: { id: string; body: any; author: string }[];
}

export interface Call {
  actor: 'user' | 'app';
  method: string;
  path: string;
  body?: any;
}

export class FakeJira {
  projects = [{ id: '10000', key: 'OPS', name: 'Ops', projectTypeKey: 'software' }];
  versions: { id: string; name: string; projectId: string }[] = [];
  issues = new Map<string, FakeIssue>();
  /** Issue keys the user cannot browse (Jira answers 404 to asUser). */
  hiddenFromUser = new Set<string>();
  /** Issue keys for which Jira answers 403 to asUser. */
  forbiddenToUser = new Set<string>();
  /** Project permissions of the user. */
  userPerms = new Set(['BROWSE_PROJECTS', 'ADMINISTER_PROJECTS', 'CREATE_ISSUES', 'DELETE_ISSUES', 'ADD_COMMENTS']);
  /** Return 429 for the next N requests. */
  throttle = 0;
  /** asUser throws (simulates missing user context / consent). */
  userUnavailable = false;
  /** Fail the Nth issue create (1-based) with HTTP 400. */
  failCreateAt = 0;
  creates = 0;
  calls: Call[] = [];
  private seq = 100;
  private clock = Date.parse('2026-12-21T10:00:00.000Z');

  tick(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString().replace('Z', '+0000');
  }

  addIssue(p: Partial<FakeIssue> & { summary: string }): FakeIssue {
    const n = ++this.seq;
    const project = this.projects.find((x) => x.id === (p.projectId ?? '10000'))!;
    const issue: FakeIssue = {
      id: String(n),
      key: p.key ?? `${project.key}-${n}`,
      projectId: project.id,
      summary: p.summary,
      description: p.description ?? null,
      labels: p.labels ?? [],
      fixVersions: p.fixVersions ?? [],
      status: p.status ?? 'To Do',
      updated: this.tick(),
      assignee: p.assignee ?? null,
      comments: [],
    };
    this.issues.set(issue.key, issue);
    return issue;
  }

  private visible(actor: 'user' | 'app', key: string) {
    return actor === 'app' || (!this.hiddenFromUser.has(key) && !this.forbiddenToUser.has(key));
  }

  handle(actor: 'user' | 'app', rawPath: string, init: { method?: string; body?: string } = {}): { status: number; body?: any; headers?: Record<string, string> } {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    this.calls.push({ actor, method, path: rawPath, body });
    if (this.throttle > 0) {
      this.throttle--;
      return { status: 429 };
    }
    const url = new URL(rawPath, 'https://jira.test');
    const path = decodeURIComponent(url.pathname);
    const q = url.searchParams;
    let m: RegExpMatchArray | null;

    if ((m = path.match(/^\/rest\/api\/3\/issue\/([^/]+)$/)) && (method === 'GET' || method === 'DELETE')) {
      const i = this.issues.get(m[1]!);
      if (i && actor === 'user' && this.forbiddenToUser.has(i.key)) return { status: 403 };
      if (!i || !this.visible(actor, i.key)) return { status: 404 };
      if (method === 'DELETE') {
        if (actor === 'user' && !this.userPerms.has('DELETE_ISSUES')) return { status: 403 };
        this.issues.delete(i.key);
        return { status: 204 };
      }
      return {
        status: 200,
        body: {
          id: i.id,
          key: i.key,
          fields: { summary: i.summary, project: { id: i.projectId }, updated: i.updated, labels: i.labels, status: { name: i.status }, assignee: i.assignee },
        },
      };
    }
    if ((m = path.match(/^\/rest\/api\/3\/issue\/([^/]+)\/comment$/)) && method === 'POST') {
      const i = this.issues.get(m[1]!);
      if (!i || !this.visible(actor, i.key)) return { status: 404 };
      if (actor === 'user' && !this.userPerms.has('ADD_COMMENTS')) return { status: 403 };
      const c = { id: String(++this.seq), body: body.body, author: actor };
      i.comments.push(c);
      i.updated = this.tick();
      return { status: 201, body: { id: c.id } };
    }
    if ((m = path.match(/^\/rest\/api\/3\/project\/([^/]+)\/versions$/))) {
      return { status: 200, body: this.versions.filter((v) => v.projectId === m![1]) };
    }
    if ((m = path.match(/^\/rest\/api\/3\/project\/([^/]+)$/))) {
      const p = this.projects.find((x) => x.key === m![1] || x.id === m![1]);
      if (p && actor === 'user' && !this.userPerms.has('BROWSE_PROJECTS')) return { status: 404 };
      return p ? { status: 200, body: p } : { status: 404 };
    }
    if ((m = path.match(/^\/rest\/api\/3\/version\/(\d+)$/)) && method === 'DELETE') {
      const v = this.versions.find((x) => x.id === m![1]);
      if (!v) return { status: 404 };
      this.versions = this.versions.filter((x) => x !== v);
      return { status: 204 };
    }
    if (path === '/rest/api/3/version' && method === 'POST') {
      if (actor === 'user' && !this.userPerms.has('ADMINISTER_PROJECTS') && !this.userPerms.has('ADMINISTER')) return { status: 403 };
      const v = { id: String(++this.seq), name: body.name, projectId: String(body.projectId) };
      this.versions.push(v);
      return { status: 201, body: v };
    }
    if ((m = path.match(/^\/rest\/api\/3\/issue\/createmeta\/(\d+)\/issuetypes$/))) {
      return { status: 200, body: { issueTypes: [{ id: '1', name: 'Sub-task', subtask: true }, { id: '2', name: 'Task', subtask: false }] } };
    }
    if (path === '/rest/api/3/issue' && method === 'POST') {
      if (actor === 'user' && !this.userPerms.has('CREATE_ISSUES')) return { status: 403 };
      this.creates++;
      if (this.failCreateAt === this.creates) return { status: 400, body: { errors: { summary: 'boom' } } };
      const f = body.fields;
      const i = this.addIssue({ summary: f.summary, projectId: f.project.id, description: f.description, labels: f.labels, fixVersions: f.fixVersions.map((v: any) => v.id) });
      return { status: 201, body: { id: i.id, key: i.key } };
    }
    if (path === '/rest/api/3/mypermissions') {
      const perms = (q.get('permissions') ?? '').split(',');
      const issueKey = q.get('issueKey');
      const canSee = !issueKey || (this.issues.has(issueKey) && this.visible('user', issueKey));
      const out: Record<string, { havePermission: boolean }> = {};
      for (const p of perms) out[p] = { havePermission: canSee && this.userPerms.has(p) };
      return { status: 200, body: { permissions: out } };
    }
    return { status: 501, body: { errorMessages: [`fake jira: no route ${method} ${path}`] } };
  }
}

// ---------------- module factories ----------------

export const world = { kvs: new FakeKvs(), jira: new FakeJira() };

export function resetWorld() {
  world.kvs = new FakeKvs();
  world.jira = new FakeJira();
}

function client(actor: 'user' | 'app') {
  return {
    requestJira: async (r: { value: string }, init: { method?: string; body?: string } = {}) => {
      if (actor === 'user' && world.jira.userUnavailable) throw new Error('NEEDS_AUTHENTICATION_ERR');
      const res = world.jira.handle(actor, r.value, init);
      const text = res.body === undefined ? '' : JSON.stringify(res.body);
      return {
        status: res.status,
        ok: res.status >= 200 && res.status < 300,
        headers: { get: (n: string) => res.headers?.[n] ?? null },
        text: async () => text,
        json: async () => (text ? JSON.parse(text) : null),
      };
    },
  };
}

export function apiModule() {
  const route = (strings: TemplateStringsArray, ...vals: unknown[]) => ({
    value: strings.reduce((acc, s, i) => acc + s + (i < vals.length ? encodeURIComponent(String(vals[i])).replace(/%2C/g, ',') : ''), ''),
  });
  return {
    default: {},
    route,
    assumeTrustedRoute: (s: string) => ({ value: s }),
    asUser: () => client('user'),
    asApp: () => client('app'),
    webTrigger: { getUrl: async () => 'https://fake.webtrigger.atlassian.app/public/abc' },
    getAppContext: () => ({
      appAri: { appId: '242a04c7-7406-4546-84aa-c835f3c10670' },
      environmentAri: { environmentId: 'env-1' },
      environmentType: 'PRODUCTION',
    }),
  };
}

export function kvsModule() {
  const proxy = new Proxy({} as any, { get: (_t, p) => (world.kvs as any)[p]?.bind?.(world.kvs) ?? (world.kvs as any)[p] });
  return { kvs: proxy, default: proxy, Filter, FilterConditions, WhereConditions };
}

export function resolverModule() {
  return {
    default: class {
      defs: Record<string, unknown> = {};
      define(name: string, fn: unknown) {
        this.defs[name] = fn;
        return this;
      }
      /** Like @forge/resolver: a handler function (with the definitions exposed for tests). */
      getDefinitions() {
        return Object.assign(async () => undefined, { defs: this.defs });
      }
    },
  };
}
