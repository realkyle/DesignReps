/// <reference types="node" />
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** One `create policy` statement. */
export interface PolicyDefinition {
  readonly name: string;
  readonly table: string;
  /** select, insert, update, delete or all. */
  readonly command: string;
  readonly roles: readonly string[];
}

/** One `grant execute on function` statement, per role. */
export interface FunctionGrant {
  readonly fn: string;
  readonly roles: readonly string[];
}

const IDENT = "([a-z_][a-z0-9_]*)";

/** Keywords that start a line inside `create table (...)` but are not columns. */
const NOT_COLUMNS = new Set(["primary", "check", "unique", "foreign", "constraint", "exclude", "like"]);

/**
 * The `public` schema as the migrations in `supabase/migrations/` define it,
 * read from the SQL text alone (no database needed, so it runs in plain Jest).
 *
 * Tests use it to keep hand-written docs (schema reference, RLS summary,
 * privacy policy) in step with the migrations: a migration that adds a table,
 * column, policy or function without a doc update makes those tests fail.
 *
 * Limits, on purpose: this is pattern matching, not a SQL parser. It knows the
 * statement forms our migrations use (`create table`, `alter table ... add /
 * rename column`, `create policy`, `create function`, `create trigger`,
 * `create index`, `grant execute`). A new form (for example `drop table`)
 * must be taught here, or the docs tests will check against a stale picture.
 */
export class MigrationSchema {
  private constructor(
    /** Each migration file in order, lower-cased, `--` comments removed. */
    private readonly migrations: readonly string[],
  ) {}

  /** Reads every `.sql` file in `dir`, in file-name (= timestamp) order. */
  static fromDirectory(dir: string): MigrationSchema {
    const files = readdirSync(dir)
      .filter((name) => name.endsWith(".sql"))
      .sort();
    return MigrationSchema.fromSql(files.map((name) => readFileSync(join(dir, name), "utf8")));
  }

  /** Builds from SQL text, one string per migration, already in order. */
  static fromSql(migrations: readonly string[]): MigrationSchema {
    if (migrations.length === 0) throw new Error("MigrationSchema: no migrations given");
    return new MigrationSchema(migrations.map((sql) => sql.replace(/--.*$/gm, "").toLowerCase()));
  }

  /** All migrations as one text, for patterns that may span statements. */
  private get allSql(): string {
    return this.migrations.join("\n");
  }

  /**
   * Statements split on `;`. Function bodies contain `;` too, so these pieces
   * are only reliable for statements without a body (tables, alters).
   */
  private get statements(): string[] {
    return this.migrations.flatMap((sql) => sql.split(";")).map((s) => s.trim());
  }

  /** Body of every `create table public.<name> (...)`, keyed by table name. */
  tableBodies(): Map<string, string> {
    const tables = new Map<string, string>();
    const create = new RegExp(`^create table (?:if not exists )?public\\.${IDENT}\\s*\\(([\\s\\S]*)\\)\\s*$`);
    for (const statement of this.statements) {
      const match = statement.match(create);
      if (match) tables.set(match[1], match[2]);
    }
    return tables;
  }

  /** Names of the tables in `public`. */
  tables(): string[] {
    return [...this.tableBodies().keys()];
  }

  /** Columns of a table: from its `create table`, then `alter table` adds and renames in order. */
  columnsOf(table: string): string[] {
    const columns = new Set<string>();
    const body = this.tableBodies().get(table) ?? "";
    for (const line of body.split("\n")) {
      const first = line.trim().match(new RegExp(`^${IDENT}\\s`))?.[1];
      if (first && !NOT_COLUMNS.has(first)) columns.add(first);
    }
    const alter = new RegExp(`^alter table (?:if exists )?(?:only )?public\\.${table}\\s`);
    const add = new RegExp(`\\badd (?:column )?(?:if not exists )?${IDENT}`, "g");
    const rename = new RegExp(`\\brename (?:column )?${IDENT} to ${IDENT}`, "g");
    for (const statement of this.statements.filter((s) => alter.test(s))) {
      for (const [, name] of statement.matchAll(add)) {
        if (!NOT_COLUMNS.has(name)) columns.add(name);
      }
      for (const [, from, to] of statement.matchAll(rename)) {
        columns.delete(from);
        columns.add(to);
      }
    }
    return [...columns];
  }

  /** Tables with `alter table public.<name> enable row level security`. */
  tablesWithRls(): string[] {
    return [...this.allSql.matchAll(new RegExp(`alter table public\\.${IDENT}\\s+enable row level security`, "g"))].map(
      (m) => m[1],
    );
  }

  /** Every `create policy "<name>" on public.<table> for <command> to <roles>`. */
  policies(): PolicyDefinition[] {
    const pattern = new RegExp(
      `create policy "([^"]+)"\\s+on public\\.${IDENT}\\s+for ${IDENT}\\s+to ([a-z_,\\s]+?)\\s+(?:using|with check)`,
      "g",
    );
    return [...this.allSql.matchAll(pattern)].map(([, name, table, command, roles]) => ({
      name,
      table,
      command,
      roles: roles.split(",").map((r) => r.trim()),
    }));
  }

  /** Names of functions created in `public`. */
  functions(): string[] {
    return [...this.allSql.matchAll(new RegExp(`create (?:or replace )?function public\\.${IDENT}\\s*\\(`, "g"))].map(
      (m) => m[1],
    );
  }

  /** Every `grant execute on function public.<fn>(...) to <roles>`. */
  functionGrants(): FunctionGrant[] {
    const pattern = new RegExp(`grant execute on function public\\.${IDENT}\\s*\\([^)]*\\)\\s+to ([a-z_,\\s]+?)\\s*(?:;|$)`, "gm");
    return [...this.allSql.matchAll(pattern)].map(([, fn, roles]) => ({
      fn,
      roles: roles.split(",").map((r) => r.trim()),
    }));
  }

  /** Every `revoke execute on function public.<fn>(...) from <roles>`. */
  functionRevokes(): FunctionGrant[] {
    const pattern = new RegExp(`revoke execute on function public\\.${IDENT}\\s*\\([^)]*\\)\\s+from ([a-z_,\\s]+?)\\s*(?:;|$)`, "gm");
    return [...this.allSql.matchAll(pattern)].map(([, fn, roles]) => ({
      fn,
      roles: roles.split(",").map((r) => r.trim()),
    }));
  }

  /** `definer` or `invoker` for a function: what its header (before the `as $$` body) says; invoker is Postgres's default. */
  securityOf(fn: string): "definer" | "invoker" {
    const header = this.allSql.match(new RegExp(`create (?:or replace )?function public\\.${fn}\\s*\\(([\\s\\S]*?)\\bas \\$`))?.[1];
    if (header === undefined) throw new Error(`MigrationSchema: no function public.${fn}`);
    return /\bsecurity definer\b/.test(header) ? "definer" : "invoker";
  }

  /**
   * Statements this reader doesn't model, found in the migrations. Each would
   * make the picture above wrong without any test noticing (for example,
   * `disable row level security` while `tablesWithRls()` still lists the
   * table), so the docs test requires this list to be empty: teach the reader
   * the new form first.
   */
  unsupportedStatements(): string[] {
    const forms = [
      /\bdisable row level security\b/g,
      /\bno force row level security\b/g,
      /\balter policy\b[^;]*/g,
      /\bdrop policy\b[^;]*/g,
      /\bdrop table\b[^;]*/g,
      /\bdrop column\b[^;]*/g,
      /\bdrop function\b[^;]*/g,
      /\balter function\b[^;]*/g,
      /\bdrop trigger\b[^;]*/g,
      /\bdrop index\b[^;]*/g,
      /\bgrant (?:all|insert|update|delete)\b[^;]*/g,
    ];
    return forms.flatMap((form) => [...this.allSql.matchAll(form)].map((m) => m[0].trim()));
  }

  /** Names of triggers created by the migrations. */
  triggers(): string[] {
    return [...this.allSql.matchAll(new RegExp(`create trigger ${IDENT}`, "g"))].map((m) => m[1]);
  }

  /** Names of indexes created explicitly with `create index` (not the ones keys and unique constraints make). */
  indexes(): string[] {
    return [...this.allSql.matchAll(new RegExp(`create (?:unique )?index (?:if not exists )?${IDENT}`, "g"))].map(
      (m) => m[1],
    );
  }

  /** Every value allowed by a `type in (...)` or `type = any (array[...])` check, across all migrations. */
  eventTypes(): string[] {
    const types = new Set<string>();
    for (const match of this.allSql.matchAll(/\btype\s*(?:in\s*\(|=\s*any\s*\(\s*array\s*\[)([^)\]]*)/g)) {
      for (const [, value] of match[1].matchAll(/'([a-z_]+)'/g)) types.add(value);
    }
    return [...types];
  }
}
