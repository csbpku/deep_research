import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultMigrationsDir = join(repoRoot, 'apps/web/prisma/migrations');
const defaultDocPath = join(repoRoot, 'docs/contracts/database-triggers.md');

function stripQuotes(identifier) {
  return identifier.replace(/^"|"$/g, '');
}

function splitTopLevelCommas(text) {
  const parts = [];
  let depth = 0;
  let inSingle = false;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'" && text[i - 1] !== '\\') {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** Replay all Prisma SQL migrations in order to derive live functions, triggers, and generated columns. */
export function extractLiveDatabaseObjects(migrationsDir = defaultMigrationsDir) {
  const migrations = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(migrationsDir, entry.name, 'migration.sql')))
    .map((entry) => entry.name)
    .sort();

  const functions = new Map();
  const droppedFunctions = new Set();
  const triggers = new Map();
  const droppedTriggers = new Set();
  const droppedTables = new Set();
  const generatedColumns = new Map();

  for (const mig of migrations) {
    const sql = readFileSync(join(migrationsDir, mig, 'migration.sql'), 'utf8');
    const ops = [];

    // 1. Standalone CREATE FUNCTION / DROP FUNCTION
    for (const m of sql.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:public\.)?("?[a-zA-Z0-9_]+"?)\s*\(/gi)) {
      ops.push({ index: m.index ?? 0, type: 'create_fn', name: stripQuotes(m[1]) });
    }
    for (const m of sql.matchAll(/DROP\s+FUNCTION\s+(?:IF\s+EXISTS\s+)?(?:public\.)?("?[a-zA-Z0-9_]+"?)/gi)) {
      ops.push({ index: m.index ?? 0, type: 'drop_fn', name: stripQuotes(m[1]) });
    }

    // 2. DROP TABLE removes dependent triggers and generated columns
    for (const m of sql.matchAll(/DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:public\.)?("?[a-zA-Z0-9_]+"?)/gi)) {
      ops.push({ index: m.index ?? 0, type: 'drop_table', table: stripQuotes(m[1]) });
    }

    // 3. Explicit CREATE TRIGGER / DROP TRIGGER (skip string templates with %I / %1$I)
    for (const m of sql.matchAll(
      /CREATE\s+TRIGGER\s+("?[a-zA-Z0-9_%$]+"?)\s+(?:BEFORE|AFTER|INSTEAD\s+OF)\b[\s\S]*?\bON\s+(?:public\.)?("?[a-zA-Z0-9_%$]+"?)/gi,
    )) {
      const trig = stripQuotes(m[1]);
      const table = stripQuotes(m[2]);
      if (trig.includes('%') || table.includes('%')) continue;
      ops.push({ index: m.index ?? 0, type: 'create_trig', trigger: trig, table });
    }
    for (const m of sql.matchAll(/DROP\s+TRIGGER\s+(?:IF\s+EXISTS\s+)?("?[a-zA-Z0-9_]+"?)\s+ON\s+(?:public\.)?("?[a-zA-Z0-9_]+"?)/gi)) {
      ops.push({ index: m.index ?? 0, type: 'drop_trig', trigger: stripQuotes(m[1]), table: stripQuotes(m[2]) });
    }

    // 4. DO $$ loops installing touch_updated_at and url_reference triggers
    for (const m of sql.matchAll(/(?:FOREACH\s+\w+\s+IN\s+ARRAY|FOR\s+\w+\s+IN\s+SELECT\s+unnest\()\s*ARRAY\[([\s\S]*?)\]([\s\S]*?)END\s+LOOP;/gi)) {
      const tables = [...m[1].matchAll(/'([a-zA-Z0-9_]+)'/g)].map((t) => t[1]);
      const body = m[2];
      for (const trigMatch of body.matchAll(/CREATE\s+TRIGGER\s+([a-zA-Z0-9_%$]+)\s+/gi)) {
        const pattern = trigMatch[1];
        for (const table of tables) {
          const triggerName = pattern.replace(/%(?:1\$)?I/g, table);
          ops.push({ index: m.index ?? 0, type: 'create_trig', trigger: triggerName, table });
        }
      }
    }

    // 5. ALTER TABLE DROP COLUMN / ADD COLUMN ... GENERATED ALWAYS AS
    for (const m of sql.matchAll(/ALTER\s+TABLE\s+(?:public\.)?("?[a-zA-Z0-9_]+"?)\s+([\s\S]*?);/gi)) {
      const table = stripQuotes(m[1]);
      const clauses = splitTopLevelCommas(m[2]);
      for (const clause of clauses) {
        const dropCol = clause.match(/DROP\s+COLUMN\s+(?:IF\s+EXISTS\s+)?("?[a-zA-Z0-9_]+"?)/i);
        if (dropCol) {
          ops.push({ index: m.index ?? 0, type: 'drop_col', table, column: stripQuotes(dropCol[1]) });
        }
        const genCol = clause.match(/ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?("?[a-zA-Z0-9_]+"?)\s+[\s\S]*?\bGENERATED\s+ALWAYS\s+AS\b/i);
        if (genCol) {
          ops.push({ index: m.index ?? 0, type: 'add_gen_col', table, column: stripQuotes(genCol[1]) });
        }
      }
    }

    ops.sort((a, b) => a.index - b.index);
    for (const op of ops) {
      if (op.type === 'create_fn') {
        functions.set(op.name, mig);
        droppedFunctions.delete(op.name);
      } else if (op.type === 'drop_fn') {
        functions.delete(op.name);
        droppedFunctions.add(op.name);
      } else if (op.type === 'create_trig') {
        const key = `${op.table}.${op.trigger}`;
        triggers.set(key, mig);
        droppedTriggers.delete(key);
        droppedTables.delete(op.table);
      } else if (op.type === 'drop_trig') {
        const key = `${op.table}.${op.trigger}`;
        triggers.delete(key);
        droppedTriggers.add(key);
      } else if (op.type === 'drop_table') {
        droppedTables.add(op.table);
        for (const key of [...triggers.keys()]) {
          if (key.startsWith(`${op.table}.`)) {
            triggers.delete(key);
          }
        }
        for (const key of [...generatedColumns.keys()]) {
          if (key.startsWith(`${op.table}.`)) {
            generatedColumns.delete(key);
          }
        }
      } else if (op.type === 'drop_col') {
        generatedColumns.delete(`${op.table}.${op.column}`);
      } else if (op.type === 'add_gen_col') {
        generatedColumns.set(`${op.table}.${op.column}`, mig);
      }
    }
  }

  return {
    functions: Object.fromEntries([...functions.entries()].sort()),
    triggers: Object.fromEntries([...triggers.entries()].sort()),
    generatedColumns: Object.fromEntries([...generatedColumns.entries()].sort()),
    droppedFunctions: [...droppedFunctions].sort(),
    droppedTriggers: [...droppedTriggers].sort(),
    droppedTables: [...droppedTables].sort(),
  };
}

/** Verify `docs/contracts/database-triggers.md` matches the live database objects from SQL migrations. */
export function verifyDbTriggersContract({
  migrationsDir = defaultMigrationsDir,
  docPath = defaultDocPath,
} = {}) {
  const live = extractLiveDatabaseObjects(migrationsDir);
  const doc = readFileSync(docPath, 'utf8');
  const activeSection = doc.split(/^##\s+已移除/m)[0];
  const errors = [];

  for (const fn of Object.keys(live.functions)) {
    if (!activeSection.includes(fn)) {
      errors.push(`Missing live SQL function in docs/contracts/database-triggers.md: ${fn}`);
    }
  }

  for (const fullTrig of Object.keys(live.triggers)) {
    const [table, trigger] = fullTrig.split('.');
    const hasTrigger = activeSection.includes(trigger)
      || (trigger.endsWith('_touch_updated_at') && activeSection.includes('<table >_touch_updated_at') || activeSection.includes('<table>_touch_updated_at'));
    const hasTable = activeSection.includes(table);
    if (!hasTrigger || !hasTable) {
      errors.push(`Missing live trigger/table in docs/contracts/database-triggers.md: ${fullTrig}`);
    }
  }

  for (const fullCol of Object.keys(live.generatedColumns)) {
    const [table, col] = fullCol.split('.');
    if (!activeSection.includes(table) || !activeSection.includes(col)) {
      errors.push(`Missing live generated column in docs/contracts/database-triggers.md: ${fullCol}`);
    }
  }

  for (const fn of live.droppedFunctions) {
    if (activeSection.includes(fn)) {
      errors.push(`Dropped SQL function still listed in active sections of database-triggers.md: ${fn}`);
    }
  }

  for (const tbl of live.droppedTables) {
    if (activeSection.includes(tbl)) {
      errors.push(`Dropped table still listed in active sections of database-triggers.md: ${tbl}`);
    }
  }

  return { live, errors };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--dump')) {
    console.log(JSON.stringify(extractLiveDatabaseObjects(), null, 2));
  } else {
    const { live, errors } = verifyDbTriggersContract();
    if (errors.length > 0) {
      console.error(errors.join('\n'));
      process.exit(1);
    }
    console.log(
      `DB triggers contract verified: ${Object.keys(live.functions).length} functions, `
      + `${Object.keys(live.triggers).length} triggers, `
      + `${Object.keys(live.generatedColumns).length} generated columns.`,
    );
  }
}
