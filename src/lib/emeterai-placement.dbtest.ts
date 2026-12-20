import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type pg from "pg";
import { ZodError } from "zod";

import { openTestDatabase } from "./db/test-database.ts";
import {
  clearDraftEmeteraiPlacement,
  EmeteraiPlacementError,
  getEmeteraiEditorStateForUser,
  setDraftEmeteraiPlacement,
} from "./emeterai-placement.ts";

// The sender's e-Meterai placement on a draft, against a real Postgres. Run
// with `npm run test:db`.

const ON = { EMETERAI_PASSWORD: "p", EMETERAI_USER: "u" };
const OFF = {};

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

async function createEnvelope(status = "draft") {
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
      ) values ($1, $2, 'Kontrak', $5, $3, 'kontrak.pdf', 10, 1, $4)
    `,
    [envelopeId, userId, `test/${envelopeId}.pdf`, "a".repeat(64), status],
  );
  // A4.
  await database.query(
    `
      insert into envelope_pages (id, envelope_id, page_number, width_pt, height_pt)
      values ($1, $2, 1, 595, 842)
    `,
    [randomUUID(), envelopeId],
  );

  return { envelopeId, userId };
}

const INPUT = {
  documentType: "3",
  documentTypeName: "Surat Perjanjian",
  page: 1,
  x: 0.5,
  y: 0.7,
};

function rejectsWith(statusCode: number) {
  return (error: unknown) => {
    assert.ok(error instanceof EmeteraiPlacementError);
    assert.equal(error.statusCode, statusCode);
    return true;
  };
}

test("with e-Meterai off there is no state and nothing can be placed", async () => {
  const { envelopeId, userId } = await createEnvelope();

  assert.equal(
    await getEmeteraiEditorStateForUser(userId, envelopeId, {
      database,
      env: OFF,
    }),
    null,
  );
  await assert.rejects(
    setDraftEmeteraiPlacement(userId, envelopeId, INPUT, {
      database,
      env: OFF,
    }),
    rejectsWith(409),
  );
});

test("a placed e-Meterai is a 100pt square where the sender put it", async () => {
  const { envelopeId, userId } = await createEnvelope();

  const before = await getEmeteraiEditorStateForUser(userId, envelopeId, {
    database,
    env: ON,
  });

  assert.ok(before);
  assert.equal(before.placement, null);
  assert.equal(before.mode, "after");
  assert.ok(before.documentTypes.length > 0);

  const placed = await setDraftEmeteraiPlacement(userId, envelopeId, INPUT, {
    database,
    env: ON,
  });

  assert.equal(placed.page, 1);
  assert.equal(placed.documentTypeName, "Surat Perjanjian");
  assert.ok(Math.abs(placed.x - 0.5) < 1e-6);
  assert.ok(Math.abs(placed.y - 0.7) < 1e-6);
  // 100pt on an A4 page, whatever size the request might have asked for.
  assert.ok(Math.abs(placed.width * 595 - 100) < 0.01);
  assert.ok(Math.abs(placed.height * 842 - 100) < 0.01);

  const after = await getEmeteraiEditorStateForUser(userId, envelopeId, {
    database,
    env: ON,
  });

  assert.deepEqual(after?.placement, placed);
});

test("the box is kept on the page", async () => {
  const { envelopeId, userId } = await createEnvelope();

  const placed = await setDraftEmeteraiPlacement(
    userId,
    envelopeId,
    { ...INPUT, x: 0.99, y: 0.99 },
    { database, env: ON },
  );

  assert.ok(placed.x + placed.width <= 1 + 1e-6);
  assert.ok(placed.y + placed.height <= 1 + 1e-6);
});

test("someone else's envelope is not found", async () => {
  const { envelopeId } = await createEnvelope();
  const { userId: stranger } = await createEnvelope();

  assert.equal(
    await getEmeteraiEditorStateForUser(stranger, envelopeId, {
      database,
      env: ON,
    }),
    null,
  );
  await assert.rejects(
    setDraftEmeteraiPlacement(stranger, envelopeId, INPUT, {
      database,
      env: ON,
    }),
    rejectsWith(404),
  );
  await assert.rejects(
    clearDraftEmeteraiPlacement(stranger, envelopeId, { database }),
    rejectsWith(404),
  );
});

test("a sent envelope's e-Meterai cannot be changed", async () => {
  const { envelopeId, userId } = await createEnvelope("sent");

  await assert.rejects(
    setDraftEmeteraiPlacement(userId, envelopeId, INPUT, {
      database,
      env: ON,
    }),
    rejectsWith(409),
  );
  await assert.rejects(
    clearDraftEmeteraiPlacement(userId, envelopeId, { database }),
    rejectsWith(409),
  );
});

test("a page that is not in the document, or an unknown type, is refused", async () => {
  const { envelopeId, userId } = await createEnvelope();

  await assert.rejects(
    setDraftEmeteraiPlacement(
      userId,
      envelopeId,
      { ...INPUT, page: 7 },
      { database, env: ON },
    ),
    rejectsWith(400),
  );
  await assert.rejects(
    setDraftEmeteraiPlacement(
      userId,
      envelopeId,
      { ...INPUT, documentTypeName: "Surat Cinta" },
      { database, env: ON },
    ),
    rejectsWith(400),
  );
  await assert.rejects(
    setDraftEmeteraiPlacement(
      userId,
      envelopeId,
      { ...INPUT, x: 4 },
      { database, env: ON },
    ),
    ZodError,
  );
});

test("clearing takes the e-Meterai off the draft", async () => {
  const { envelopeId, userId } = await createEnvelope();

  await setDraftEmeteraiPlacement(userId, envelopeId, INPUT, {
    database,
    env: ON,
  });
  await clearDraftEmeteraiPlacement(userId, envelopeId, { database });

  const state = await getEmeteraiEditorStateForUser(userId, envelopeId, {
    database,
    env: ON,
  });

  assert.equal(state?.placement, null);
});
