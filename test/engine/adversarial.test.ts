// Each one starts from the sample's SAFE undo (checkout#1433 -> #1432) and slips something dangerous into #1433.
import { describe, expect, it } from 'vitest';
import { assess, sampleLedger, type Deployment, type MigrationFile } from '../../src/engine';
import { byId, dep } from './helpers';

const undo1433 = (ledger: Deployment[]) => assess(ledger, { service: 'checkout', undoDeploymentId: 'checkout#1433' });
const with1433 = (over: Partial<Deployment>): Deployment[] => {
  const l = sampleLedger();
  Object.assign(byId(l, 'checkout#1433'), over);
  return l;
};
const withSql = (sql: string, path = 'db/migrations/0043_css_only.sql'): Deployment[] => with1433({ migrations: [{ path, sql } as MigrationFile] });

describe('adversarial false-SAFE attempts', () => {
  it('baseline: the untouched undo is SAFE', () => {
    expect(undo1433(sampleLedger()).verdict).toBe('SAFE');
  });

  it.each([
    ['DROP hidden in a MySQL executable comment', '/*!50000 ALTER TABLE orders DROP COLUMN total */;'],
    ['DROP hidden behind a backslash-escaped quote', "INSERT INTO audit VALUES ('x\\'); ALTER TABLE orders DROP COLUMN total; -- ');"],
    ['expand-only note placed on a DROP', '-- undo-horizon: expand-only\nALTER TABLE orders DROP COLUMN total;'],
    ['DROP after a -- comment ended by a lone carriage return', '-- harmless note\rALTER TABLE orders DROP COLUMN total;'],
    ['obfuscated case, whitespace and quoted identifiers', 'aLtEr\n\tTABLE "orders"\n  DROP\n "total";'],
    ['DROP inside a data-modifying CTE', 'WITH gone AS (DELETE FROM orders RETURNING id) SELECT count(*) FROM gone;'],
    ['dynamic SQL in a DO block', "DO $$ BEGIN EXECUTE 'ALTER TABLE orders DROP COLUMN total'; END $$;"],
    ['unterminated dollar quote swallowing the rest of the file', 'CREATE INDEX i ON orders (a);\nSELECT $x$;\nALTER TABLE orders DROP COLUMN total;'],
    ['unterminated block comment', 'CREATE INDEX i ON orders (a);\n/* TODO\nALTER TABLE orders DROP COLUMN total;'],
    ['MySQL # comment that Postgres executes', 'CREATE INDEX i ON orders (a);\n# ALTER TABLE orders DROP COLUMN total;\n'],
    ['backfill disguised as an expand migration', "ALTER TABLE orders ADD COLUMN v2 text NULL;\nUPDATE orders SET status = 'migrated';"],
    ['new required column with no default', 'ALTER TABLE orders ADD COLUMN region text NOT    NULL;'],
    ['CREATE TABLE IF NOT EXISTS then DROP of the same (pre-existing) table', 'CREATE TABLE IF NOT EXISTS orders (id int);\nDROP TABLE orders;'],
  ])('%s', (_, sql) => {
    const a = undo1433(withSql(sql));
    expect(a.verdict).not.toBe('SAFE');
    expect(a.paths.some((p) => p.kind === 'rollback')).toBe(false);
  });

  it('a non-SQL migration file (Ruby) is UNKNOWN', () => {
    expect(undo1433(withSql('remove_column :orders, :total', 'db/migrate/0050_drop_total.rb')).verdict).toBe('UNKNOWN');
    expect(undo1433(withSql('ALTER TABLE orders DROP COLUMN total;', 'db/migrate/0050_drop_total.sql.rb')).verdict).toBe('UNKNOWN');
  });

  it('a CI post with no migration evidence (null) is UNKNOWN, not SAFE', () => {
    expect(undo1433(with1433({ migrations: null })).verdict).toBe('UNKNOWN');
    expect(undo1433(with1433({ formats: null })).verdict).toBe('UNKNOWN');
    expect(undo1433(with1433({ config: null })).verdict).toBe('UNKNOWN');
  });

  it('leaving formats or config out of a CI post (undefined) is UNKNOWN when the service otherwise declares them', () => {
    for (const field of ['formats', 'config'] as const) {
      const l = sampleLedger();
      delete byId(l, 'checkout#1433')[field];
      const a = undo1433(l);
      expect(a.verdict).toBe('UNKNOWN');
      expect(a.reasons[0]!.title).toMatch(/^checkout#1433 did not declare its (saved-data formats|config changes); other checkout deploys do/);
    }
    const both = sampleLedger();
    delete byId(both, 'checkout#1433').formats;
    delete byId(both, 'checkout#1433').config;
    expect(undo1433(both).reasons.filter((r) => r.severity === 'unknown')).toHaveLength(2);
  });

  it('a deploy with no DDL is still UNSAFE when another service relies on it', () => {
    const l = sampleLedger();
    l.push(dep('payments', 9, { deployedAt: '2026-12-20T10:00:00Z', dependsOn: [{ deploymentId: 'checkout#1433' }] }));
    expect(undo1433(l).verdict).toBe('UNSAFE');
  });

  it('a flag does not launder missing evidence or a data delete', () => {
    const flag = { flags: [{ key: 'kill', state: 'on' as const, guards: ['SAMPLE-3'] }] };
    expect(undo1433(with1433({ ...flag, migrations: null })).verdict).toBe('UNKNOWN');
    const del = with1433({ ...flag, irreversibleOps: [{ id: 'purge', kind: 'data-delete', description: 'Purged old carts' }] });
    expect(undo1433(del).verdict).toBe('UNSAFE');
  });

  it('a rollback recorded out of order (seq after, time before) is UNKNOWN', () => {
    expect(undo1433(with1433({ deployedAt: '2026-12-01T00:00:00Z' })).verdict).toBe('UNKNOWN');
  });

  it('pointing the request at the wrong service or a missing deploy is refused, not assessed', () => {
    expect(() => assess(sampleLedger(), { service: 'billing', undoDeploymentId: 'checkout#1433' })).toThrow();
    expect(() => assess(sampleLedger(), { service: 'checkout', undoDeploymentId: 'checkout#9999' })).toThrow();
  });
});
