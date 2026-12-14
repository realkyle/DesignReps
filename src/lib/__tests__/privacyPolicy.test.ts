/// <reference types="node" />
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { MigrationSchema } from "../../../scripts/schema/MigrationSchema";

/**
 * Keeps the public privacy policy (site/privacy/index.html) in sync with the
 * schema. Every column of a per-user table must appear in that table's rows of
 * the policy's reference table, and every event type must be listed.
 * A migration that adds a stored field without updating the policy fails here.
 */
const ROOT = resolve(__dirname, "../../..");
const MIGRATIONS_DIR = join(ROOT, "supabase/migrations");
const POLICY = readFileSync(join(ROOT, "site/privacy/index.html"), "utf8");
const HOME = readFileSync(join(ROOT, "site/index.html"), "utf8");

/** Distinct email addresses in a page. */
function emailsIn(html: string): Set<string> {
  return new Set(html.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) ?? []);
}

/** Tables holding per-user data. tracks/lessons are shared content, not personal data. */
const PERSONAL_TABLES = ["users", "progress", "events"] as const;

const schema = MigrationSchema.fromDirectory(MIGRATIONS_DIR);

/** `<code>` names in the policy's reference rows for one table (rows whose first cell is that table). */
function policyFieldsOf(table: string): Set<string> {
  const fields = new Set<string>();
  for (const [row] of POLICY.matchAll(/<tr>[\s\S]*?<\/tr>/g)) {
    const cells = [...row.matchAll(/<td>([\s\S]*?)<\/td>/g)].map((cell) => cell[1]);
    if (cells[0] !== `<code>${table}</code>`) continue;
    for (const [, name] of cells.slice(1).join(" ").matchAll(/<code>([a-z_]+)<\/code>/g)) fields.add(name);
  }
  return fields;
}

describe("privacy policy matches the schema", () => {
  it.each(PERSONAL_TABLES)("finds the columns of %s in the migrations", (table) => {
    expect(schema.columnsOf(table).length).toBeGreaterThan(0);
  });

  it.each(PERSONAL_TABLES.flatMap((table) => schema.columnsOf(table).map((column) => [table, column])))(
    "lists %s.%s in that table's rows",
    (table, column) => {
      expect(policyFieldsOf(table).has(column)).toBe(true);
    },
  );

  it("covers every table that holds per-user data", () => {
    const perUser = [...schema.tableBodies()]
      .filter(([, body]) => /\buser_id\b|references (?:public\.users|auth\.users)/.test(body))
      .map(([name]) => name);
    expect(perUser.filter((name) => !(PERSONAL_TABLES as readonly string[]).includes(name))).toEqual([]);
  });

  it("lists every event type", () => {
    const types = schema.eventTypes();
    expect(types).toEqual(
      expect.arrayContaining(["app_opened", "lesson_started", "lesson_completed", "scenario_completed"]),
    );
    expect(types.filter((type) => !POLICY.includes(`<code>${type}</code>`))).toEqual([]);
  });

  it("contains exactly one email address (the project contact), and no school address", () => {
    expect(emailsIn(POLICY).size).toBe(1);
    expect(POLICY).not.toMatch(/@[a-z0-9.-]*\.edu\b/i);
  });

  it("has no unfilled placeholder, so a draft can't be published", () => {
    expect(POLICY).not.toContain("CONTACT_EMAIL");
  });
});

/**
 * The home page is the App Store Support URL, so it must show a contact (guideline 1.5).
 * It must be the policy's contact, so the two pages can't drift apart.
 */
describe("home page support contact", () => {
  it("shows a Support line with the same address as the privacy policy", () => {
    const [policyContact] = emailsIn(POLICY);
    const supportLine = HOME.match(/<p>Support: <a href="mailto:([^"]+)">([^<]+)<\/a><\/p>/);
    expect(supportLine).not.toBeNull();
    const [, mailto, shown] = supportLine!;
    expect(mailto).toBe(policyContact);
    expect(shown).toBe(policyContact);
  });

  it("contains no other email address", () => {
    expect([...emailsIn(HOME)]).toEqual([...emailsIn(POLICY)]);
  });
});
