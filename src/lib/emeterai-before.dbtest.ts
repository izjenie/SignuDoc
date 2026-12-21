import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

import { PDFDocument } from "pdf-lib";
import type pg from "pg";

import { openTestDatabase } from "./db/test-database.ts";
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "./electronic-records-disclosure.ts";
import { getEmeteraiStatusForEnvelope } from "./emeterai-placement.ts";
import { EnvelopeMutationError, sendDraftEnvelope } from "./envelopes.ts";
import { verifyAuditChain } from "./services/audit.ts";
import type {
  EmailService,
  TransactionalEmailMessage,
} from "./services/email.ts";
import { emeteraiBoxOnPage } from "./services/emeterai/placement.ts";
import {
  getEmeteraiPlacement,
  saveEmeteraiPlacement,
} from "./services/emeterai/store.ts";
import {
  startPeruriStandIn,
  type PeruriStandIn,
} from "./services/emeterai/test-support.ts";
import { findSignatures } from "./services/pdf-incremental.ts";
import { issueSigningLink } from "./services/signing-links.ts";
import {
  buildEnvelopeEmeteraiBaseKey,
  buildEnvelopeSignedPdfKey,
} from "./services/storage-keys.ts";
import {
  createStorageService,
  type StorageService,
} from "./services/storage.ts";
import {
  getSigningDocumentForToken,
  recordSignerConsent,
  submitSigningForToken,
} from "./signing.ts";

// The e-Meterai affixed when the envelope is sent (mode "before"), against
// a real Postgres and a stand-in for Peruri: the signers are shown the
// document with it, and their signatures and the seal are added on top of
// that file without changing a byte of it. Run with `npm run test:db`.

process.env.APP_URL ??= "https://sign.example.test";

const DAY = 24 * 60 * 60;

let database: pg.Pool;
let workDir: string;
let storageService: StorageService;
let peruri: PeruriStandIn;
let env: Record<string, string>;
let storedMode: string | null = null;
let sent: TransactionalEmailMessage[] = [];
const createdUsers: string[] = [];

const emailService: EmailService = {
  async send(message) {
    sent.push(message);

    return {
      accepted: [message.to],
      messageId: `m-${String(sent.length)}`,
      rejected: [],
    };
  },
  async sendBatch() {
    throw new Error("not used");
  },
};

before(async () => {
  database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-emeterai-before-"));
  Object.assign(process.env, {
    EMAIL_CAPTURE_DIR: path.join(workDir, "outbox"),
    EMAIL_DRIVER: "capture",
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: workDir,
  });
  storageService = createStorageService();
  peruri = await startPeruriStandIn();
  // The install's default, with no choice stored: the mode comes from here.
  env = { ...peruri.env, EMETERAI_MODE: "before" };

  const stored = await database.query<{ emeterai_mode: string | null }>(
    `select emeterai_mode from app_settings where id`,
  );

  storedMode = stored.rows[0]?.emeterai_mode ?? null;
  await database.query(`update app_settings set emeterai_mode = null where id`);
});

beforeEach(() => {
  sent = [];
  peruri.state.calls.length = 0;
  peruri.state.failures = {};
  peruri.state.quota = 10;
  peruri.state.rewritesDocument = false;
  peruri.state.stampRequests.length = 0;
});

after(async () => {
  await database.query(`update app_settings set emeterai_mode = $1 where id`, [
    storedMode,
  ]);
  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();
  await peruri.close();
  await rm(workDir, { force: true, recursive: true });
});

function sha256(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** A draft with one signer, a signature field and, unless told not to, an e-Meterai. */
async function createDraft({ withEmeterai = true } = {}) {
  const userId = randomUUID();
  const envelopeId = randomUUID();
  const signerId = randomUUID();
  const fieldId = randomUUID();
  const sourcePdf = await PDFDocument.create();

  sourcePdf.addPage([612, 792]);
  sourcePdf.addPage([612, 792]);

  const bytes = await sourcePdf.save();
  const key = `test/${envelopeId}.pdf`;

  await storageService.putObject({
    body: bytes,
    contentType: "application/pdf",
    key,
  });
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
      ) values ($1, $2, 'Perjanjian Kerja', 'draft', $3, 'kerja.pdf', $4, 2, $5)
    `,
    [envelopeId, userId, key, bytes.length, sha256(bytes)],
  );
  await database.query(
    `
      insert into envelope_pages (id, envelope_id, page_number, width_pt, height_pt)
      values ($1, $3, 1, 612, 792), ($2, $3, 2, 612, 792)
    `,
    [randomUUID(), randomUUID(), envelopeId],
  );
  await database.query(
    `
      insert into signers (id, envelope_id, name, email, sign_order, status)
      values ($1, $2, 'Riley Recipient', $3, 1, 'pending')
    `,
    [signerId, envelopeId, `${signerId}@example.test`],
  );
  await database.query(
    `
      insert into fields (
        id, envelope_id, signer_id, type, page, x, y, width, height
      ) values ($1, $2, $3, 'signature', 1, 0.1, 0.1, 0.2, 0.05)
    `,
    [fieldId, envelopeId, signerId],
  );

  if (withEmeterai) {
    await saveEmeteraiPlacement(
      envelopeId,
      {
        documentType: "3",
        documentTypeName: "Surat Perjanjian",
        envelopeId,
        page: 2,
        ...emeteraiBoxOnPage(
          { heightPt: 792, widthPt: 612 },
          { x: 0.25, y: 0.5 },
        ),
      },
      database,
    );
  }

  return { envelopeId, fieldId, signerId, userId };
}

function send(draft: { envelopeId: string; userId: string }) {
  return sendDraftEnvelope(
    draft.userId,
    draft.envelopeId,
    { senderEmail: "sam@example.test", senderName: "Sam Sender" },
    { database, env },
  );
}

/** A link of the test's own for the signer who was just invited. */
async function linkFor(signerId: string) {
  const now = Math.floor(Date.now() / 1000);
  const link = await issueSigningLink({ expiresInSeconds: DAY, issuedAt: now });
  const updated = await database.query(
    `
      update signers
      set signing_token_hash = $1, signing_token_expires_at = $2
      where id = $3 and status = 'notified'
    `,
    [link.tokenHash, link.exp, signerId],
  );

  assert.equal(updated.rowCount, 1);
  await recordSignerConsent(
    link.token,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    { database },
  );

  return link.token;
}

async function envelopeRow(envelopeId: string) {
  const result = await database.query<{
    revision_key: string | null;
    revision_sha256: string | null;
    sent_at: number | null;
    signed_pdf_key: string | null;
    signed_pdf_sha256: string | null;
    status: string;
  }>(
    `
      select status, sent_at, revision_key, revision_sha256, signed_pdf_key,
             signed_pdf_sha256
      from envelopes where id = $1
    `,
    [envelopeId],
  );

  return result.rows[0]!;
}

async function eventsOf(envelopeId: string, event: string) {
  const result = await database.query<{
    metadata: Record<string, unknown> | null;
  }>(
    `
      select metadata from audit_events
      where envelope_id = $1 and event = $2
      order by sequence
    `,
    [envelopeId, event],
  );

  return result.rows.map((row) => row.metadata);
}

function notSent(pattern: RegExp) {
  return (error: unknown) => {
    assert.ok(error instanceof EnvelopeMutationError);
    assert.equal(error.statusCode, 502);
    assert.match(error.message, /not sent/);
    assert.match(error.message, pattern);

    return true;
  };
}

test("the e-Meterai is affixed when the envelope is sent, and signing adds to that file without changing it", async () => {
  const draft = await createDraft();
  const identity = { envelopeId: draft.envelopeId, userId: draft.userId };

  await send(draft);

  // One e-Meterai, made for this document when it was sent.
  assert.deepEqual(peruri.state.calls, [
    "login",
    "upload",
    "serial",
    "stamp",
    "download",
  ]);
  assert.equal(peruri.state.quota, 9);

  const request = peruri.state.stampRequests[0]!;

  // Page 2, top-left corner at (25%, 50%) of 612 x 792 pt.
  assert.equal(request.visSignaturePage, 2);
  assert.equal(request.visLLX, 153);
  assert.equal(request.visURX, 253);
  assert.equal(request.visLLY, 296);
  assert.equal(request.visURY, 396);

  const serialNumber = peruri.state.serialNumbers.at(-1)!;
  const sentRow = await envelopeRow(draft.envelopeId);
  const placement = await getEmeteraiPlacement(draft.envelopeId, database);

  assert.equal(sentRow.status, "sent");
  assert.equal(sentRow.revision_key, buildEnvelopeEmeteraiBaseKey(identity));
  assert.equal(placement?.mode, "before");
  assert.equal(placement?.serialNumber, serialNumber);
  assert.equal(placement?.stampedAt, sentRow.sent_at);
  assert.equal(placement?.attemptStartedAt, null);

  const base = (await storageService.getObject(sentRow.revision_key!)).body;

  assert.equal(sha256(base), sentRow.revision_sha256);
  assert.ok(Buffer.from(base).includes(`emeterai-stand-in-${serialNumber}`));

  // On record from the start, and shown on the envelope's page.
  assert.equal(
    (await eventsOf(draft.envelopeId, "sent"))[0]?.emeterai,
    "before",
  );

  const affixed = await eventsOf(draft.envelopeId, "emeterai_affixed");

  assert.equal(affixed.length, 1);
  assert.equal(affixed[0]?.serialNumber, serialNumber);
  assert.equal(affixed[0]?.beforeSigning, true);
  assert.equal(
    (
      await getEmeteraiStatusForEnvelope(
        { id: draft.envelopeId, status: "sent" },
        { database },
      )
    )?.state,
    "affixed",
  );

  // The signer is shown the document with the e-Meterai on it.
  const token = await linkFor(draft.signerId);
  const shown = await getSigningDocumentForToken(token, { database });

  assert.equal(sha256(shown.body), sentRow.revision_sha256);

  peruri.state.calls.length = 0;
  await submitSigningForToken(
    token,
    {
      clientTimezoneOffsetMinutes: 0,
      fields: [
        {
          fieldId: draft.fieldId,
          inputMethod: "typed",
          type: "signature",
          value: "Riley Recipient",
        },
      ],
    },
    { database, emailService, emeterai: { env }, storageService },
  );

  // Nothing more is asked of Peruri: the e-Meterai is already on.
  assert.deepEqual(peruri.state.calls, []);

  const done = await envelopeRow(draft.envelopeId);

  assert.equal(done.status, "completed");
  assert.equal(done.signed_pdf_key, buildEnvelopeSignedPdfKey(identity));

  const signedPdf = (await storageService.getObject(done.signed_pdf_key!)).body;

  assert.equal(sha256(signedPdf), done.signed_pdf_sha256);
  // The file Peruri signed is still there, byte for byte, at the start.
  assert.ok(signedPdf.length > base.length);
  assert.ok(Buffer.from(signedPdf.subarray(0, base.length)).equals(base));

  // What was added: the signature, and a seal over the whole file.
  const added = Buffer.from(signedPdf.subarray(base.length));

  assert.ok(
    added.includes(`signudoc-field-${draft.fieldId}`) ||
      added.includes("/Stamp"),
  );

  const seal = findSignatures(signedPdf).at(-1)!;

  assert.equal(seal.subFilter, "ETSI.CAdES.detached");
  assert.equal(seal.byteRange[0], 0);
  assert.ok(seal.byteRange[1] > base.length);
  assert.equal(seal.byteRange[2] + seal.byteRange[3], signedPdf.length);
  assert.ok(seal.contents.length > 0);
  // The seal was made over exactly these bytes: its CMS holds their digest.
  assert.ok(
    seal.contents.includes(
      createHash("sha256")
        .update(signedPdf.subarray(0, seal.byteRange[1]))
        .update(signedPdf.subarray(seal.byteRange[2]))
        .digest(),
    ),
  );

  if (process.env.EMETERAI_KEEP_SIGNED_PDF) {
    await writeFile(process.env.EMETERAI_KEEP_SIGNED_PDF, signedPdf);
  }

  // It still opens, with both pages.
  assert.equal(
    (
      await PDFDocument.load(signedPdf, { updateMetadata: false })
    ).getPageCount(),
    2,
  );
  assert.equal((await verifyAuditChain(draft.envelopeId, database)).ok, true);

  // Everyone is sent that file.
  const attachment = sent
    .filter((message) => message.template === "completion_notification")
    .flatMap((message) => message.attachments ?? [])
    .find((file) => file.filename.endsWith("signed.pdf"));

  assert.ok(attachment);
  assert.equal(sha256(attachment.content), done.signed_pdf_sha256);
});

test("without quota the envelope is not sent, and is sent once there is some", async () => {
  const draft = await createDraft();

  peruri.state.quota = 0;
  await assert.rejects(send(draft), notSent(/e-Meterai/));

  const failed = await getEmeteraiPlacement(draft.envelopeId, database);

  assert.equal((await envelopeRow(draft.envelopeId)).status, "draft");
  assert.equal(failed?.lastErrorCode, "93");
  assert.equal(failed?.stampedAt, null);
  assert.equal(failed?.attemptStartedAt, null);
  assert.deepEqual(await eventsOf(draft.envelopeId, "sent"), []);

  peruri.state.quota = 1;
  await send(draft);

  assert.equal((await envelopeRow(draft.envelopeId)).status, "sent");
  assert.ok(
    (await getEmeteraiPlacement(draft.envelopeId, database))?.stampedAt,
  );
  assert.equal(peruri.state.quota, 0);
});

test("sending again after a failed stamp uses the serial number already made", async () => {
  const draft = await createDraft();

  peruri.state.failures = { stamp: 1 };
  await assert.rejects(send(draft), notSent(/e-Meterai/));

  const made = peruri.state.serialNumbers.length;
  const serialNumber = peruri.state.serialNumbers.at(-1)!;

  assert.equal(peruri.state.quota, 9);
  assert.equal(
    (await getEmeteraiPlacement(draft.envelopeId, database))?.serialNumber,
    serialNumber,
  );

  peruri.state.calls.length = 0;
  await send(draft);

  assert.deepEqual(peruri.state.calls, ["login", "stamp", "download"]);
  assert.equal(peruri.state.serialNumbers.length, made);
  assert.equal(peruri.state.quota, 9);
  assert.equal(
    (await getEmeteraiPlacement(draft.envelopeId, database))?.serialNumber,
    serialNumber,
  );
});

test("a serial number made for another document is not put on this one", async () => {
  const draft = await createDraft();

  peruri.state.failures = { stamp: 1 };
  await assert.rejects(send(draft), notSent(/e-Meterai/));

  const made = peruri.state.serialNumbers.length;

  // As if the serial number had been made for a different file.
  await database.query(
    `update envelope_emeterai set upload_fingerprint = 'source:other' where envelope_id = $1`,
    [draft.envelopeId],
  );
  peruri.state.calls.length = 0;
  await send(draft);

  assert.deepEqual(peruri.state.calls, [
    "login",
    "upload",
    "serial",
    "stamp",
    "download",
  ]);
  assert.equal(peruri.state.serialNumbers.length, made + 1);
  assert.equal(
    (await getEmeteraiPlacement(draft.envelopeId, database))?.serialNumber,
    peruri.state.serialNumbers.at(-1),
  );
});

test("a serial number made for one document type is not used once the sender picks another", async () => {
  const draft = await createDraft();

  peruri.state.failures = { stamp: 1 };
  await assert.rejects(send(draft), notSent(/e-Meterai/));

  const made = peruri.state.serialNumbers.length;

  // The sender changes the document type before sending again.
  await saveEmeteraiPlacement(
    draft.envelopeId,
    {
      documentType: "2",
      documentTypeName: "Akta Notaris",
      envelopeId: draft.envelopeId,
      page: 2,
      ...emeteraiBoxOnPage(
        { heightPt: 792, widthPt: 612 },
        { x: 0.25, y: 0.5 },
      ),
    },
    database,
  );
  peruri.state.calls.length = 0;
  await send(draft);

  assert.deepEqual(peruri.state.calls, [
    "login",
    "upload",
    "serial",
    "stamp",
    "download",
  ]);
  assert.equal(peruri.state.serialNumbers.length, made + 1);

  const affixed = await eventsOf(draft.envelopeId, "emeterai_affixed");

  assert.equal(affixed[0]?.documentType, "2");
  assert.equal(affixed[0]?.serialNumber, peruri.state.serialNumbers.at(-1));
});

test("a stamped document that nothing can be added to is refused, and the envelope is not sent", async () => {
  const draft = await createDraft();

  peruri.state.rewritesDocument = true;
  await assert.rejects(send(draft), notSent(/cannot be added to/));

  assert.equal((await envelopeRow(draft.envelopeId)).status, "draft");
  assert.equal((await envelopeRow(draft.envelopeId)).revision_key, null);
  assert.equal(
    (
      await storageService.headObject(
        buildEnvelopeEmeteraiBaseKey({
          envelopeId: draft.envelopeId,
          userId: draft.userId,
        }),
      )
    ).exists,
    false,
  );
});

test("an envelope without an e-Meterai is sent as usual", async () => {
  const draft = await createDraft({ withEmeterai: false });

  await send(draft);

  const row = await envelopeRow(draft.envelopeId);

  assert.equal(row.status, "sent");
  assert.equal(row.revision_key, null);
  assert.deepEqual(peruri.state.calls, []);
  assert.equal(
    (await eventsOf(draft.envelopeId, "sent"))[0]?.emeterai,
    undefined,
  );
});
