/// <reference types="node" />
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { MigrationSchema } from "../MigrationSchema";

/**
 * Keeps the public backend docs in step with supabase/migrations/:
 *   supabase/SCHEMA.md        tables, columns, Mermaid ERD, triggers, indexes, functions
 *   .github/assets/erd.html   the ERD drawn to erd.png
 *   supabase/SECURITY.md      RLS tables, policies, function grants
 *   api/README.md             every Edge Function, client RPC and readable table
 * A migration that adds (or renames) one of these without a doc update fails
 * here, and so does a doc that names a table or column that doesn't exist.
 * It checks names, not meaning: what the rules *do* is proven by pgTAP.
 */
const ROOT = resolve(__dirname, "../../..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

const schema = MigrationSchema.fromDirectory(join(ROOT, "supabase/migrations"));
const SCHEMA_MD = read("supabase/SCHEMA.md");
const SECURITY_MD = read("supabase/SECURITY.md");
const API_MD = read("api/README.md");
const ERD_HTML = read(".github/assets/erd.html");

const tables = schema.tables();

/** The text of SCHEMA.md's `### \`<table>\`` section, up to the next heading. */
function schemaSection(table: string): string {
  const start = SCHEMA_MD.indexOf(`### \`${table}\``);
  if (start < 0) return "";
  const next = SCHEMA_MD.slice(start + 1).search(/\n#{2,3} /);
  return next < 0 ? SCHEMA_MD.slice(start) : SCHEMA_MD.slice(start, start + 1 + next);
}

/** Column names listed as rows (`| \`name\` |`) in a markdown section. */
function columnRows(section: string): string[] {
  return [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]);
}

/** Attribute names inside one entity of the Mermaid erDiagram. */
function mermaidColumns(entity: string): string[] {
  const block = SCHEMA_MD.match(new RegExp(`\\n\\s+${entity} \\{([^}]*)\\}`))?.[1] ?? "";
  return [...block.matchAll(/^\s*[a-z]+ ([a-z_]+)/gm)].map((m) => m[1]);
}

/** Column names inside one table box of erd.html (`<h2>name<` up to the next box). */
function erdColumns(table: string): string[] {
  const box = ERD_HTML.split('<div class="t ').find((chunk) => chunk.includes(`<h2>${table}<`)) ?? "";
  return [...box.matchAll(/<span class="n">([a-z_]+)<\/span>/g)].map((m) => m[1]);
}

/** A markdown table row in SECURITY.md that starts with `| \`<first>\` |`. */
function securityRows(first: string): string[] {
  return SECURITY_MD.split("\n").filter((line) => line.startsWith(`| \`${first}`));
}

/** Rows of SECURITY.md's "Function grants" table whose first cell is `<fn>(...)`. */
function grantRows(fn: string): string[] {
  const start = SECURITY_MD.indexOf("## Function grants");
  const end = SECURITY_MD.indexOf("\n## ", start + 1);
  return SECURITY_MD.slice(start, end < 0 ? undefined : end)
    .split("\n")
    .filter((line) => line.startsWith(`| \`${fn}(`));
}

describe("the migrations are parsed", () => {
  it("finds the 5 tables, 4 policies and 4 functions the docs were written from", () => {
    // If this fails, the parser missed something or a migration was added: update both.
    expect([...tables].sort()).toEqual(["events", "lessons", "progress", "tracks", "users"]);
    expect(schema.policies()).toHaveLength(4);
    expect(schema.functions()).toHaveLength(4);
  });

  it("use only statement forms the reader models (otherwise teach MigrationSchema first)", () => {
    expect(schema.unsupportedStatements()).toEqual([]);
  });
});

describe("supabase/SCHEMA.md matches the migrations", () => {
  it.each(tables)("has a section for %s listing exactly its columns", (table) => {
    expect(columnRows(schemaSection(table)).sort()).toEqual(schema.columnsOf(table).sort());
  });

  it("documents no table the migrations don't create", () => {
    const documented = [...SCHEMA_MD.matchAll(/^### `([a-z_]+)`/gm)].map((m) => m[1]);
    expect(documented.sort()).toEqual([...tables].sort());
  });

  it.each(tables)("draws %s in the Mermaid ERD with exactly its columns", (table) => {
    expect(mermaidColumns(table).sort()).toEqual(schema.columnsOf(table).sort());
  });

  it.each(tables)("links %s in the Mermaid ERD", (table) => {
    expect(SCHEMA_MD).toMatch(new RegExp(`(?:\\s${table} [|}{o]|[|}{o] ${table} :)`));
  });

  it.each([...schema.triggers(), ...schema.indexes(), ...schema.functions()])("names %s", (name) => {
    expect(SCHEMA_MD).toContain(`\`${name}`);
  });
});

/** SCHEMA.md's "Functions" table row for `<fn>(...)`. */
function schemaFunctionRow(fn: string): string | undefined {
  return SCHEMA_MD.split("\n").find((line) => line.startsWith(`| \`${fn}(`));
}

describe("supabase/SCHEMA.md functions table", () => {
  it.each(schema.functions())("gives %s the security mode the migration sets", (fn) => {
    expect(schemaFunctionRow(fn)).toContain(`| ${schema.securityOf(fn)} |`);
  });
});

describe(".github/assets/erd.html (the ERD image) matches the migrations", () => {
  it.each(tables)("draws %s with exactly its columns", (table) => {
    expect(erdColumns(table).sort()).toEqual(schema.columnsOf(table).sort());
  });
});

describe("supabase/SECURITY.md matches the migrations", () => {
  it("covers a table only if RLS is enabled on it, and RLS is enabled on every table", () => {
    expect(schema.tablesWithRls().sort()).toEqual([...tables].sort());
  });

  it.each(tables)("has an access-matrix row for %s", (table) => {
    expect(securityRows(table).length).toBeGreaterThan(0);
  });

  it.each(schema.policies().map((p) => [p.name, p.table, p] as const))(
    'lists the policy "%s" on its table %s, for select by authenticated',
    (name, table, policy) => {
      const row = securityRows(table).find((line) => line.toLowerCase().includes(`"${name}"`));
      expect(row).toBeDefined();
      // The page says every policy is a select policy for authenticated; keep that true.
      expect(policy.command).toBe("select");
      expect(policy.roles).toEqual(["authenticated"]);
    },
  );

  it("lists no policy the migrations don't create", () => {
    const documented = [...SECURITY_MD.matchAll(/^\| `[a-z_]+` \| "([^"]+)" \|/gm)].map((m) => m[1].toLowerCase());
    expect(documented.sort()).toEqual(schema.policies().map((p) => p.name).sort());
  });

  it.each(schema.functions())("has a function-grants row for %s", (fn) => {
    expect(grantRows(fn)).toHaveLength(1);
  });

  it.each(schema.functionGrants().flatMap((g) => g.roles.map((role) => [g.fn, role] as const)))(
    "says %s is executable by %s",
    (fn, role) => {
      expect(grantRows(fn)[0]).toContain(`\`${role}\``);
    },
  );
});

describe("supabase/SECURITY.md function grants match the migrations", () => {
  it.each(schema.functions())("gives %s the security mode the migration sets", (fn) => {
    expect(grantRows(fn)[0]).toContain(`| ${schema.securityOf(fn)} |`);
  });

  it.each(schema.functionRevokes().flatMap((r) => r.roles.map((role) => [r.fn, role] as const)))(
    "says execute on %s is revoked from %s",
    (fn, role) => {
      const revoked = grantRows(fn)[0]?.match(/revoked from ([^)]*)\)/)?.[1] ?? "";
      expect(revoked).toContain(`\`${role}\``);
    },
  );

  it.each(schema.functions().filter((fn) => schema.securityOf(fn) === "definer"))(
    "has %s (security definer) revoked from public, so not everyone can run it with its owner's rights",
    (fn) => {
      expect(schema.functionRevokes().some((r) => r.fn === fn && r.roles.includes("public"))).toBe(true);
    },
  );
});

describe("api/README.md lists everything a client can call", () => {
  const edgeFunctions = readdirSync(join(ROOT, "supabase/functions"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_"))
    .map((entry) => entry.name);

  it.each(edgeFunctions)("lists the Edge Function %s", (fn) => {
    expect(API_MD).toContain(`POST /functions/v1/${fn}\``);
  });

  const clientRpcs = schema
    .functionGrants()
    .filter((g) => g.roles.includes("authenticated") || g.roles.includes("anon"))
    .map((g) => g.fn);

  it("finds the client RPCs", () => {
    expect(clientRpcs).toEqual(["log_event"]);
  });

  it.each(clientRpcs)("lists the RPC %s", (fn) => {
    expect(API_MD).toContain(`POST /rest/v1/rpc/${fn}\``);
  });

  it.each(schema.policies().filter((p) => p.command === "select").map((p) => p.table))(
    "lists the table read on %s",
    (table) => {
      expect(API_MD).toContain(`GET /rest/v1/${table}\``);
    },
  );
});
