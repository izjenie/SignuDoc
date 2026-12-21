import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type pg from "pg";

import { openTestDatabase } from "../../db/test-database.ts";
import {
  deleteEmeteraiPlacement,
  getEmeteraiPlacement,
  recordEmeteraiStamp,
  saveEmeteraiPlacement,
} from "./store.ts";

// The e-Meterai placement table against a real Postgres. Run with
// `npm run test:db`.

let database: pg.Pool;
const createdUsers: string[] = [];

before(async () => {
  database = await openTestDatabase();
});

after(async () => {
  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();
});

async function createEnvelope(): Promise<string> {
  const userId = randomUUID();
  const envelopeId = randomUUID();

  createdUsers.push(userId);
  await database.query(
    `insert into public."user" (id, name, email, role) values ($1, 'Sam Sender', $2, 'user')`,
    [userId, `${userId}@example.test`],
  );
  await database.query(
    `
      insert into envelopes (
        id, user_id, title, status, source_pdf_key, source_pdf_filename,
        source_pdf_size_bytes, page_count, source_pdf_hash
      ) values ($1, $2, 'Kontrak', 'draft', $3, 'kontrak.pdf', 10, 1, $4)
    `,
    [envelopeId, userId, `test/${envelopeId}.pdf`, "a".repeat(64)],
  );

  return envelopeId;
}

const PLACEMENT = {
  documentType: "4b",
  documentTypeName: "Dokumen pelunasan utang (lebih dari 5 juta)",
  height: 0.12,
  page: 1,
  width: 0.18,
  x: 0.08,
  y: 0.08,
};

test("an envelope has no placement until one is saved", async () => {
  const envelopeId = await createEnvelope();

  assert.equal(await getEmeteraiPlacement(envelopeId, database), null);
});

test("a saved placement is read back, with no serial yet", async () => {
  const envelopeId = await createEnvelope();

  await saveEmeteraiPlacement(envelopeId, PLACEMENT, database);
  const record = await getEmeteraiPlacement(envelopeId, database);

  assert.ok(record);
  assert.equal(record.envelopeId, envelopeId);
  assert.equal(record.documentType, "4b");
  assert.equal(record.page, 1);
  assert.equal(record.serialNumber, null);
  assert.equal(record.stampedAt, null);
});

test("saving again replaces the placement, not adds a second", async () => {
  const envelopeId = await createEnvelope();

  await saveEmeteraiPlacement(envelopeId, PLACEMENT, database);
  await saveEmeteraiPlacement(
    envelopeId,
    {
      ...PLACEMENT,
      documentType: "3",
      documentTypeName: "Surat Perjanjian",
      page: 2,
      x: 0.5,
    },
    database,
  );
  const record = await getEmeteraiPlacement(envelopeId, database);
  const { rows } = await database.query(
    `select count(*)::int as n from envelope_emeterai where envelope_id = $1`,
    [envelopeId],
  );

  assert.equal(rows[0].n, 1);
  assert.equal(record?.documentType, "3");
  assert.equal(record?.documentTypeName, "Surat Perjanjian");
  assert.equal(record?.page, 2);
});

test("recording a stamp keeps the placement and adds the serial", async () => {
  const envelopeId = await createEnvelope();

  await saveEmeteraiPlacement(envelopeId, PLACEMENT, database);
  await recordEmeteraiStamp(
    envelopeId,
    { serialNumber: "SN12345", stampedAt: 1_800_000_000 },
    database,
  );
  const record = await getEmeteraiPlacement(envelopeId, database);

  assert.equal(record?.serialNumber, "SN12345");
  assert.equal(record?.stampedAt, 1_800_000_000);
  assert.equal(record?.documentType, "4b");
});

test("deleting the envelope removes its placement", async () => {
  const envelopeId = await createEnvelope();

  await saveEmeteraiPlacement(envelopeId, PLACEMENT, database);
  await database.query(`delete from envelopes where id = $1`, [envelopeId]);

  assert.equal(await getEmeteraiPlacement(envelopeId, database), null);
});

test("deleteEmeteraiPlacement removes just the placement", async () => {
  const envelopeId = await createEnvelope();

  await saveEmeteraiPlacement(envelopeId, PLACEMENT, database);
  await deleteEmeteraiPlacement(envelopeId, database);

  assert.equal(await getEmeteraiPlacement(envelopeId, database), null);
});
