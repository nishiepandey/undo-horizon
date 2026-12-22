import { describe, expect, it } from 'vitest';
import { analyzeMigrationFile, classifyMigration, newWindowContext, type StatementFinding } from '../../src/engine';

const run = (text: string, path = 'db/m.sql'): StatementFinding[] => classifyMigration({ path, sql: text });
const classes = (text: string): string[] => run(text).map((f) => f.migrationClass);
const one = (text: string, path?: string): StatementFinding => {
  const fs = run(text, path);
  expect(fs).toHaveLength(1);
  return fs[0]!;
};

describe('classifyMigration: classes', () => {
  it.each([
    ['CREATE TABLE refunds (id bigint primary key);', 'expand'],
    ['CREATE INDEX idx_a ON orders (a);', 'expand'],
    ['CREATE INDEX CONCURRENTLY idx_a ON orders (a);', 'expand'],
    ['ALTER TABLE orders ADD COLUMN note text;', 'expand'],
    ['ALTER TABLE orders ADD COLUMN note text NULL;', 'expand'],
    ['ALTER TABLE orders ADD COLUMN n int NOT NULL DEFAULT 0;', 'expand'],
    ["COMMENT ON COLUMN orders.note IS 'free text; may be empty';", 'expand'],
    ['CREATE VIEW v_orders AS SELECT id FROM orders;', 'expand'],
    ['GRANT SELECT ON orders TO reporting;', 'expand'],
    ['ALTER TABLE orders RENAME COLUMN ref TO reference;', 'contract'],
    ['ALTER TABLE orders RENAME TO orders_old;', 'contract'],
    ['RENAME TABLE orders TO orders_old;', 'contract'],
    ['ALTER TABLE orders ALTER COLUMN total TYPE numeric(12,2);', 'contract'],
    ['ALTER TABLE orders ALTER COLUMN total SET NOT NULL;', 'contract'],
    ['ALTER TABLE orders ADD COLUMN region text NOT NULL;', 'contract'],
    ['ALTER TABLE orders ADD CONSTRAINT total_pos CHECK (total > 0);', 'contract'],
    ['ALTER TABLE orders ADD CONSTRAINT uq_ref UNIQUE (ref);', 'contract'],
    ['ALTER TABLE orders ADD CONSTRAINT fk_c FOREIGN KEY (cid) REFERENCES customers (id);', 'contract'],
    ['DROP VIEW v_orders;', 'contract'],
    ['ALTER TABLE orders MODIFY total decimal(12,2);', 'contract'],
    ['ALTER TABLE orders DROP COLUMN legacy_ref;', 'destroy'],
    ['DROP TABLE orders;', 'destroy'],
    ['DELETE FROM orders WHERE created < now();', 'destroy'],
    ['TRUNCATE orders;', 'destroy'],
    ["UPDATE orders SET status = 'x';", 'rewrite'],
    ['DO $$ BEGIN PERFORM 1; END $$;', 'unknown'],
    ['CALL refresh_all();', 'unknown'],
    ['ALTER TYPE mood ADD VALUE \'meh\';', 'unknown'],
    ['INSERT INTO orders (id) VALUES (1);', 'unknown'],
    ['FROBNICATE orders;', 'unknown'],
  ])('%s -> %s', (text, cls) => {
    const fs = run(text);
    expect(fs.map((f) => f.migrationClass)).toContain(cls);
    // the worst class wins: nothing worse than the expected class is reported
    const rank = { expand: 0, rewrite: 1, unknown: 2, contract: 3, destroy: 4 } as const;
    for (const f of fs) {
      if (f.fileLevel) continue;
      expect(rank[f.migrationClass]).toBeLessThanOrEqual(rank[cls as keyof typeof rank]);
    }
  });

  it('a non-.sql file is unknown', () => {
    const f = one('class Backfill < ActiveRecord::Migration; end', 'db/migrate/0050_backfill.rb');
    expect(f.migrationClass).toBe('unknown');
    expect(f.fileLevel).toBe(true);
  });

  it('destroy takes precedence over contract in one statement', () => {
    expect(one('ALTER TABLE orders RENAME COLUMN a TO b, DROP COLUMN c;').migrationClass).toBe('destroy');
  });

  it('DROP of an object created earlier in the window is contract, of an older object destroy', () => {
    const ctx = newWindowContext();
    analyzeMigrationFile({ path: 'a.sql', sql: 'CREATE TABLE tmp_x (id int); ALTER TABLE orders ADD COLUMN v2 text;' }, ctx);
    const fs = analyzeMigrationFile({ path: 'b.sql', sql: 'DROP TABLE tmp_x; ALTER TABLE orders DROP COLUMN v2; ALTER TABLE orders DROP COLUMN v1;' }, ctx);
    expect(fs.map((f) => f.migrationClass)).toEqual(['contract', 'contract', 'destroy']);
  });

  it('IF NOT EXISTS objects may predate the window, so dropping them is destroy', () => {
    const ctx = newWindowContext();
    analyzeMigrationFile({ path: 'a.sql', sql: 'CREATE TABLE IF NOT EXISTS orders (id int); ALTER TABLE t ADD COLUMN IF NOT EXISTS c int;' }, ctx);
    const fs = analyzeMigrationFile({ path: 'b.sql', sql: 'DROP TABLE orders; ALTER TABLE t DROP COLUMN c;' }, ctx);
    expect(fs.map((f) => f.migrationClass)).toEqual(['destroy', 'destroy']);
  });

  it('UPDATE touching only columns added in the window is expand; touching older columns is rewrite', () => {
    const ctx = newWindowContext();
    const fs = analyzeMigrationFile(
      {
        path: 'a.sql',
        sql: 'ALTER TABLE orders ADD COLUMN ref_v2 text NULL;\nUPDATE orders SET ref_v2 = ref;\nUPDATE orders SET ref_v2 = ref, ref = NULL;',
      },
      ctx,
    );
    expect(fs.map((f) => f.migrationClass)).toEqual(['expand', 'expand', 'rewrite']);
  });
});

describe('classifyMigration: statement splitter', () => {
  it('reports 1-based line numbers of the first token, skipping comments and blank lines', () => {
    const fs = run('-- header\n\nCREATE TABLE a (id int);\n/* block\ncomment */\nALTER TABLE b\n  DROP COLUMN id;\n');
    expect(fs.map((f) => [f.line, f.migrationClass])).toEqual([
      [3, 'expand'],
      [6, 'destroy'],
    ]);
  });

  it('does not split on semicolons inside quotes, identifiers or comments', () => {
    const fs = run(
      "COMMENT ON TABLE a IS 'x; DROP TABLE a;';\n" +
        'CREATE TABLE "we;ird" (id int);\n' +
        '-- DROP TABLE a;\n' +
        '/* DROP TABLE a; */\n' +
        "INSERT INTO a VALUES ('it''s; fine');\n",
    );
    expect(fs.map((f) => [f.line, f.migrationClass])).toEqual([
      [1, 'expand'],
      [2, 'expand'],
      [5, 'unknown'],
    ]);
  });

  it('keeps $$ and $tag$ bodies together', () => {
    const fs = run(
      'CREATE FUNCTION f() RETURNS int AS $body$\nBEGIN\n  DELETE FROM x; RETURN 1;\nEND;\n$body$ LANGUAGE plpgsql;\nCREATE INDEX i ON t (c);\n',
    );
    const stmt = fs.filter((f) => !f.fileLevel);
    expect(stmt.map((f) => [f.line, f.migrationClass])).toEqual([
      [1, 'unknown'],
      [6, 'expand'],
    ]);
    // Postgres and MySQL split a $$ body differently: flagged for a human, never silently expand.
    expect(fs.some((f) => f.fileLevel && f.migrationClass === 'unknown')).toBe(true);
  });

  it('handles a multi-line statement and a last statement without a semicolon', () => {
    const fs = run('ALTER TABLE orders\n  ADD COLUMN a text,\n  ADD COLUMN b text NOT NULL;\nDROP TABLE x');
    expect(fs.map((f) => [f.line, f.migrationClass])).toEqual([
      [1, 'contract'],
      [4, 'destroy'],
    ]);
  });

  it('an unterminated quote or comment is unknown from that line on', () => {
    const fs = run("CREATE TABLE a (id int);\nINSERT INTO a VALUES ('oops);\nDROP TABLE a;");
    expect(fs.some((f) => f.migrationClass === 'unknown' && f.line === 2)).toBe(true);
    const gs = run('CREATE TABLE a (id int);\n/* never closed\nDROP TABLE a;');
    expect(gs.some((f) => f.migrationClass === 'unknown' && f.line === 2)).toBe(true);
  });

  it('excerpts collapse whitespace, drop comments and stay within 160 characters', () => {
    const f = one('ALTER   TABLE orders -- why\n   DROP COLUMN legacy_ref;');
    expect(f.excerpt).toBe('ALTER TABLE orders DROP COLUMN legacy_ref;');
    const long = one(`CREATE TABLE t (${Array.from({ length: 60 }, (_, i) => `c${i} int`).join(', ')});`);
    expect(long.excerpt.length).toBeLessThanOrEqual(160);
  });

  it('is case-insensitive', () => {
    expect(classes('aLtEr TaBlE orders dRoP cOlUmN x;')).toEqual(['destroy']);
  });
});

describe('expand-only annotation', () => {
  it.each(['-- undo-horizon: expand-only', '-- backstep: expand-only', '--  UNDO-HORIZON:   expand-only'])(
    '%s turns rewrite/unknown directly below into expand',
    (note) => {
      const fs = run(`${note}\nUPDATE orders SET status = 'x';\nINSERT INTO a VALUES (1);`);
      expect(fs.map((f) => [f.migrationClass, f.annotationLine])).toEqual([
        ['expand', 1],
        ['unknown', undefined],
      ]);
    },
  );

  it('never overrides contract or destroy', () => {
    expect(classes('-- undo-horizon: expand-only\nALTER TABLE orders DROP COLUMN x;')).toEqual(['destroy']);
    expect(classes('-- undo-horizon: expand-only\nALTER TABLE orders RENAME COLUMN a TO b;')).toEqual(['contract']);
  });

  it('applies only when directly above (no blank line, no other comment between)', () => {
    expect(classes('-- undo-horizon: expand-only\n\nUPDATE a SET b = 1;')).toEqual(['rewrite']);
    expect(classes('-- undo-horizon: expand-only\n-- because\nUPDATE a SET b = 1;')).toEqual(['rewrite']);
    // a trailing note on a statement line is not "directly above" the next statement
    expect(classes('UPDATE x SET y = 1; -- undo-horizon: expand-only\nUPDATE a SET b = 1;')).toEqual(['rewrite', 'rewrite']);
  });

  it('a non-SQL file annotated on line 1 is expand', () => {
    const f = one('# undo-horizon: expand-only\nputs 1', 'db/migrate/0051_noop.rb');
    expect(f.migrationClass).toBe('expand');
    expect(f.annotationLine).toBe(1);
  });
});

describe('dialect tricks (Postgres vs MySQL readings)', () => {
  it('a MySQL executable comment hiding DROP is reported', () => {
    const fs = run('/*!50000 DROP TABLE orders */;\nCREATE INDEX i ON t (c);');
    expect(fs.some((f) => f.migrationClass === 'destroy')).toBe(true);
    expect(fs.some((f) => f.fileLevel && f.migrationClass === 'unknown')).toBe(true);
  });

  it('a backslash-escaped quote that hides DROP from one dialect is reported', () => {
    const fs = run("INSERT INTO a VALUES ('x\\'); DROP TABLE orders; -- ');");
    expect(fs.some((f) => f.migrationClass === 'destroy')).toBe(true);
  });

  it('a MySQL # comment is not trusted to hide a statement', () => {
    const fs = run('CREATE INDEX i ON t (c);\n# DROP TABLE orders;\n');
    expect(fs.some((f) => f.migrationClass !== 'expand')).toBe(true);
  });
});
