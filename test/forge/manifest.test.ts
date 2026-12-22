// Static checks on manifest.yml: every handler exists as an export of src/index.ts, references resolve, the module set
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
vi.mock('@forge/api', async () => (await import('./fakes')).apiModule());
vi.mock('@forge/kvs', async () => (await import('./fakes')).kvsModule());
vi.mock('@forge/resolver', async () => (await import('./fakes')).resolverModule());
vi.mock('../../src/engine', async () => (await import('./fakeEngine')).engineModule());
import * as entry from '../../src/index';
import type { OutputKey } from '../../src/webtrigger/ingest';

const manifest = parse(readFileSync(join(__dirname, '../../manifest.yml'), 'utf8'));
const m = manifest.modules;

describe('manifest.yml', () => {
  it('declares exactly the Undo Horizon modules (no validator, trigger or dynamic web trigger)', () => {
    expect(Object.keys(m).sort()).toEqual(['action', 'function', 'jira:issuePanel', 'jira:projectPage', 'rovo:mcp', 'webtrigger'].sort());
    expect(manifest.app.runtime.name).toBe('nodejs22.x');
    expect(manifest.app.id).toBe('ari:cloud:ecosystem::app/242a04c7-7406-4546-84aa-c835f3c10670');
    expect(m['jira:projectPage'][0].title).toBe('Undo Horizon');
    expect(m['jira:issuePanel'][0].title).toBe('Undo Horizon');
    const code = readFileSync(join(__dirname, '../../manifest.yml'), 'utf8')
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n');
    expect(code).not.toMatch(/eval-classify|validator/i);
  });

  it('every function handler is exported by src/index.ts', () => {
    for (const f of m.function) {
      const [file, name] = String(f.handler).split('.');
      expect(file).toBe('index');
      expect(typeof (entry as Record<string, unknown>)[name!]).toBe('function');
    }
  });

  it('every module function/resource reference resolves; keys are unique', () => {
    const fnKeys = new Set(m.function.map((f: any) => f.key));
    const resKeys = new Set(manifest.resources.map((r: any) => r.key));
    for (const [type, list] of Object.entries(m)) {
      if (type === 'function') continue;
      for (const mod of list as any[]) {
        if (mod.function) expect(fnKeys.has(mod.function)).toBe(true);
        if (mod.resolver?.function) expect(fnKeys.has(mod.resolver.function)).toBe(true);
        if (mod.resource) expect(resKeys.has(mod.resource)).toBe(true);
      }
    }
    const actionKeys = new Set(m.action.map((a: any) => a.key));
    expect(m['rovo:mcp'][0].tools.sort()).toEqual(['assess-rollback', 'undo-horizon']);
    for (const t of m['rovo:mcp'][0].tools) expect(actionKeys.has(t)).toBe(true);
    const all = Object.values(m).flatMap((list) => (list as any[]).map((x) => x.key));
    expect(new Set(all).size).toBe(all.length);
  });

  it('MCP tools are read-only, accept optional source, and app.rovo is within limits', () => {
    for (const a of m.action) {
      expect(a.actionVerb).toBe('GET');
      expect(a.description.length).toBeLessThanOrEqual(255);
      expect(a.inputs.source.required).toBe(false);
      expect(a.inputs.projectKey.required).toBe(true);
    }
    const rovo = manifest.app.rovo;
    expect(rovo.tag.length).toBeLessThanOrEqual(8);
    expect(rovo.description.length).toBeLessThanOrEqual(100);
    expect(rovo.keywords.join('').length).toBeLessThanOrEqual(50);
  });

  it('the web trigger is static with an output for every OutputKey and valid JSON bodies', () => {
    expect(m.webtrigger).toHaveLength(1);
    const wt = m.webtrigger[0];
    expect(wt.key).toBe('ingest-deployment');
    expect(wt.response.type).toBe('static');
    const keys: OutputKey[] = ['created', 'bad-request', 'invalid', 'unauthorized', 'conflict', 'too-large', 'ledger-full', 'busy', 'server-error'];
    expect(wt.response.outputs.map((o: any) => o.key).sort()).toEqual([...keys].sort());
    const status = Object.fromEntries(wt.response.outputs.map((o: any) => [o.key, o.statusCode]));
    expect(status).toMatchObject({ created: 201, 'bad-request': 400, invalid: 400, unauthorized: 401, conflict: 409, 'too-large': 413 });
    for (const o of wt.response.outputs) expect(() => JSON.parse(o.body)).not.toThrow();
  });

  it('keeps previously deployed entities (cannot be deleted) and adds ledger-head', () => {
    const ents = Object.fromEntries(manifest.app.storage.entities.map((e: any) => [e.name, e]));
    expect(Object.keys(ents).sort()).toEqual(['audit-entry', 'ledger-head', 'step-state']);
    for (const a of ['projectId', 'day', 'at', 'by', 'stepId', 'env', 'from', 'to', 'reason']) expect(ents['audit-entry'].attributes[a]).toBeDefined();
    for (const a of ['action', 'scope', 'deploymentId', 'revision']) expect(ents['audit-entry'].attributes[a]).toBeDefined();
    expect(ents['ledger-head'].attributes.revision.type).toBe('integer');
  });

  it('scopes: the SPEC set plus manage:jira-project for the sample fix version', () => {
    expect(manifest.permissions.scopes.sort()).toEqual(['manage:jira-project', 'read:jira-user', 'read:jira-work', 'storage:app', 'write:jira-work'].sort());
  });
});

// Forge's own manifest validator (@forge/manifest, the package `forge lint` uses). Offline equivalent of its schema
// checks; skipped when the package or the UI build (a declared resource path) is absent.
const req = createRequire(__filename);
let forgeManifest: any = null;
try {
  forgeManifest = req('@forge/manifest');
} catch {
  forgeManifest = null;
}
const uiBuilt = existsSync(join(__dirname, '../../static/ui/build/index.html'));

describe.skipIf(!forgeManifest || !uiBuilt)('Forge manifest validator (offline lint)', () => {
  it('FullValidationProcessor reports no errors', async () => {
    const cwd = process.cwd();
    process.chdir(join(__dirname, '../..'));
    try {
      const r = await new forgeManifest.FullValidationProcessor({}).process('manifest.yml');
      // Tolerated offline finding: the stale offline schema's rejection of app.rovo (accepted by forge lint/deploy).
      const errors = (r.errors ?? []).filter((e: { message?: string }) => e.message !== "app should NOT have additional property 'rovo'");
      expect(errors).toEqual([]);
    } finally {
      process.chdir(cwd);
    }
  });
});
