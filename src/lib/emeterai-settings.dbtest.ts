import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";

import type pg from "pg";

import { openTestDatabase } from "./db/test-database.ts";
import { getEmeteraiEditorStateForUser } from "./emeterai-placement.ts";
import { EmeteraiSettingsError, setEmeteraiMode } from "./emeterai-settings.ts";
import { verifySystemAuditChain } from "./services/system-audit.ts";
import { invalidateSettingsCache, readStoredSettings } from "./settings.ts";

// The administrator's choice of when the e-Meterai is affixed, against a
// real Postgres. Run with `npm run test:db`.

const ON = { EMETERAI_PASSWORD: "p", EMETERAI_USER: "u" };

let database: pg.Pool;
let modeBefore: string | null | undefined;
const createdUsers: string[] = [];

before(async () => {
  database = await openTestDatabase();

  const row = await database.query<{ emeterai_mode: string | null }>(
    `select emeterai_mode from app_settings where id`,
  );

  modeBefore = row.rows[0]?.emeterai_mode;
});

beforeEach(async () => {
  await database.query(`update app_settings set emeterai_mode = null where id`);
  invalidateSettingsCache();
});

after(async () => {
  // Other test files share this database: leave the setting as it was.
  if (modeBefore !== undefined) {
    await database.query(
      `update app_settings set emeterai_mode = $1 where id`,
      [modeBefore],
    );
  }

  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();
});

async function createAdmin() {
  const id = randomUUID();

  createdUsers.push(id);
  await database.query(
    `insert into public."user" (id, name, email, role) values ($1, 'Ada Admin', $2, 'admin')`,
    [id, `${id}@example.test`],
  );

  return { email: `${id}@example.test`, userId: id };
}

async function lastSettingsChange() {
  const { rows } = await database.query<{
    actor_user_id: string | null;
    metadata: { changes?: Record<string, { from: unknown; to: unknown }> };
  }>(
    `select actor_user_id, metadata from system_audit_events
      where event = 'settings_changed'
      order by sequence desc limit 1`,
  );

  return rows[0] ?? null;
}

test("a chosen mode is stored, and written to the install's audit trail", async () => {
  const admin = await createAdmin();

  assert.equal(
    await setEmeteraiMode(admin, "placeholder", { database, env: {} }),
    "placeholder",
  );
  assert.equal(
    (await readStoredSettings(database))?.emeteraiMode,
    "placeholder",
  );

  const change = await lastSettingsChange();

  assert.equal(change?.actor_user_id, admin.userId);
  assert.deepEqual(change?.metadata.changes, {
    emeteraiMode: { from: "after", to: "placeholder" },
  });
  assert.equal((await verifySystemAuditChain(database)).ok, true);
});

test("choosing the mode already in effect by default stores it without an audit line", async () => {
  const admin = await createAdmin();
  const before = await lastSettingsChange();

  await setEmeteraiMode(admin, "before", {
    database,
    env: { EMETERAI_MODE: "before" },
  });

  assert.equal((await readStoredSettings(database))?.emeteraiMode, "before");
  assert.deepEqual(await lastSettingsChange(), before);
});

test("something that is not a mode is refused and changes nothing", async () => {
  const admin = await createAdmin();

  for (const mode of ["sometimes", "", null, undefined, 3]) {
    await assert.rejects(
      setEmeteraiMode(admin, mode, { database, env: {} }),
      (error: unknown) =>
        error instanceof EmeteraiSettingsError && error.statusCode === 400,
    );
  }

  assert.equal(
    (await readStoredSettings(database))?.emeteraiMode ?? null,
    null,
  );
});

test("the editor is told the mode the administrator chose", async () => {
  const admin = await createAdmin();
  const envelopeId = randomUUID();

  await database.query(
    `
      insert into envelopes (
        id, user_id, title, status, source_pdf_key, source_pdf_filename,
        source_pdf_size_bytes, page_count, source_pdf_hash
      ) values ($1, $2, 'Kontrak', 'draft', $3, 'kontrak.pdf', 10, 1, $4)
    `,
    [envelopeId, admin.userId, `test/${envelopeId}.pdf`, "a".repeat(64)],
  );

  const byDefault = await getEmeteraiEditorStateForUser(
    admin.userId,
    envelopeId,
    { database, env: { ...ON, EMETERAI_MODE: "before" } },
  );

  assert.equal(byDefault?.mode, "before");

  await setEmeteraiMode(admin, "placeholder", { database, env: ON });

  const chosen = await getEmeteraiEditorStateForUser(admin.userId, envelopeId, {
    database,
    env: { ...ON, EMETERAI_MODE: "before" },
  });

  assert.equal(chosen?.mode, "placeholder");
});
