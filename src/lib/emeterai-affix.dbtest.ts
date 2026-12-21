import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

import { PDFDocument } from "pdf-lib";
import type pg from "pg";

import { openTestDatabase } from "./db/test-database.ts";
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "./electronic-records-disclosure.ts";
import { verifyAuditChain } from "./services/audit.ts";
import type {
  EmailService,
  TransactionalEmailMessage,
} from "./services/email.ts";
import type { EmeteraiMode } from "./services/emeterai/config.ts";
import { emeteraiBoxOnPage } from "./services/emeterai/placement.ts";
import {
  claimEmeteraiAttempt,
  EMETERAI_ATTEMPT_LEASE_SECONDS,
  getEmeteraiPlacement,
  saveEmeteraiPlacement,
  setEmeteraiModeForEnvelope,
} from "./services/emeterai/store.ts";
import {
  startPeruriStandIn,
  type PeruriStandIn,
} from "./services/emeterai/test-support.ts";
import { issueSigningLink } from "./services/signing-links.ts";
import {
  buildEnvelopeCertificateKey,
  buildEnvelopeSignedPdfKey,
  buildEnvelopeStampedCertificateKey,
  buildEnvelopeStampedPdfKey,
  getRecipientCertificateKey,
} from "./services/storage-keys.ts";
import {
  createStorageService,
  type StorageService,
} from "./services/storage.ts";
import {
  finishEnvelopeWithoutEmeterai,
  recordSignerConsent,
  retryEmeteraiForEnvelope,
  SigningMutationError,
  submitSigningForToken,
} from "./signing.ts";
import { verifyDocumentHash } from "./verify.ts";

// The e-Meterai going on a document everyone has signed, against a real
// Postgres and a stand-in for Peruri. Run with `npm run test:db`.

process.env.APP_URL ??= "https://sign.example.test";

const DAY = 24 * 60 * 60;

let database: pg.Pool;
let workDir: string;
let storageService: StorageService;
let peruri: PeruriStandIn;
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
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-emeterai-"));
  Object.assign(process.env, {
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: workDir,
  });
  storageService = createStorageService();
  peruri = await startPeruriStandIn();
});

beforeEach(() => {
  sent = [];
  peruri.state.calls.length = 0;
  peruri.state.failures = {};
  peruri.state.quota = 10;
  peruri.state.stampRequests.length = 0;
});

after(async () => {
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

/**
 * An envelope out for signature with one signer, who has a link and has
 * agreed to electronic records, and an e-Meterai placed on page 1.
 */
async function createEnvelope(mode: EmeteraiMode | null | "no-placement") {
  const userId = randomUUID();
  const envelopeId = randomUUID();
  const signerId = randomUUID();
  const fieldId = randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const sourcePdf = await PDFDocument.create();

  sourcePdf.addPage([612, 792]);

  const bytes = await sourcePdf.save();
  const key = `test/${envelopeId}.pdf`;
  const link = await issueSigningLink({ expiresInSeconds: DAY, issuedAt: now });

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
        source_pdf_size_bytes, page_count, source_pdf_hash, sent_at, expires_at
      ) values ($1, $2, 'Perjanjian Sewa', 'sent', $3, 'sewa.pdf', $4, 1, $5, $6, $7)
    `,
    [envelopeId, userId, key, bytes.length, sha256(bytes), now, now + 30 * DAY],
  );
  await database.query(
    `
      insert into envelope_pages (id, envelope_id, page_number, width_pt, height_pt)
      values ($1, $2, 1, 612, 792)
    `,
    [randomUUID(), envelopeId],
  );
  await database.query(
    `
      insert into signers (
        id, envelope_id, name, email, sign_order, status,
        signing_token_hash, signing_token_expires_at, turn_started_at,
        last_notified_at
      ) values ($1, $2, 'Riley Recipient', $3, 1, 'notified', $4, $5, $6, $6)
    `,
    [
      signerId,
      envelopeId,
      `${signerId}@example.test`,
      link.tokenHash,
      link.exp,
      now,
    ],
  );
  await database.query(
    `
      insert into fields (
        id, envelope_id, signer_id, type, page, x, y, width, height
      ) values ($1, $2, $3, 'signature', 1, 0.1, 0.1, 0.2, 0.05)
    `,
    [fieldId, envelopeId, signerId],
  );
  await recordSignerConsent(
    link.token,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    { database },
  );

  if (mode !== "no-placement") {
    await saveEmeteraiPlacement(
      envelopeId,
      {
        documentType: "3",
        documentTypeName: "Surat Perjanjian",
        envelopeId,
        page: 1,
        ...emeteraiBoxOnPage(
          { heightPt: 792, widthPt: 612 },
          { x: 0.5, y: 0.7 },
        ),
      },
      database,
    );

    if (mode) {
      await setEmeteraiModeForEnvelope(envelopeId, mode, database);
    }
  }

  return { envelopeId, fieldId, token: link.token, userId };
}

function sign(envelope: { fieldId: string; token: string }) {
  return submitSigningForToken(
    envelope.token,
    {
      clientTimezoneOffsetMinutes: 0,
      fields: [
        {
          fieldId: envelope.fieldId,
          inputMethod: "typed",
          type: "signature",
          value: "Riley Recipient",
        },
      ],
    },
    {
      database,
      emailService,
      emeterai: { env: peruri.env },
      storageService,
    },
  );
}

async function envelopeRow(envelopeId: string) {
  const result = await database.query<{
    evidence_key: string;
    evidence_sha256: string;
    recipient_evidence_sha256: string;
    signed_pdf_key: string;
    signed_pdf_sha256: string;
    status: string;
  }>(
    `
      select status, signed_pdf_key, signed_pdf_sha256, evidence_key,
             evidence_sha256, recipient_evidence_sha256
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

function completionEmails() {
  return sent.filter(
    (message) => message.template === "completion_notification",
  );
}

function attachedSignedPdf(message: TransactionalEmailMessage) {
  return message.attachments?.find((attachment) =>
    attachment.filename.endsWith("signed.pdf"),
  )?.content;
}

test("the e-Meterai is affixed once the last signer has signed", async () => {
  const envelope = await createEnvelope("after");
  const identity = {
    envelopeId: envelope.envelopeId,
    userId: envelope.userId,
  };

  await sign(envelope);

  // Peruri was asked for one e-Meterai, in order.
  assert.deepEqual(peruri.state.calls, [
    "login",
    "upload",
    "serial",
    "stamp",
    "download",
  ]);
  assert.equal(peruri.state.quota, 9);

  // Where the sender put it: 100 pt square, top-left corner at (50%, 70%)
  // of a 612 x 792 pt page, measured from the bottom-left as PDF does.
  const request = peruri.state.stampRequests[0]!;

  assert.equal(request.visSignaturePage, 1);
  assert.equal(request.visLLX, 306);
  assert.equal(request.visURX, 406);
  assert.equal(request.visLLY, 137.6);
  assert.equal(request.visURY, 237.6);

  const serialNumber = peruri.state.serialNumbers.at(-1)!;
  const row = await envelopeRow(envelope.envelopeId);

  // The envelope's signed PDF is the one Peruri gave back.
  assert.equal(row.status, "completed");
  assert.equal(row.signed_pdf_key, buildEnvelopeStampedPdfKey(identity));

  const signedPdf = (await storageService.getObject(row.signed_pdf_key)).body;

  assert.equal(sha256(signedPdf), row.signed_pdf_sha256);
  assert.ok(
    Buffer.from(signedPdf).includes(`emeterai-stand-in-${serialNumber}`),
  );

  // Both certificates were made again for it, and are what is stored.
  assert.equal(
    row.evidence_key,
    buildEnvelopeStampedCertificateKey({ ...identity, audience: "internal" }),
  );
  assert.equal(
    sha256((await storageService.getObject(row.evidence_key)).body),
    row.evidence_sha256,
  );
  assert.equal(
    sha256(
      (
        await storageService.getObject(
          getRecipientCertificateKey(row.evidence_key),
        )
      ).body,
    ),
    row.recipient_evidence_sha256,
  );

  // The files made when the signer signed are gone, and none is left queued.
  for (const key of [
    buildEnvelopeSignedPdfKey(identity),
    buildEnvelopeCertificateKey({ ...identity, audience: "internal" }),
    buildEnvelopeCertificateKey({ ...identity, audience: "recipient" }),
  ]) {
    assert.equal((await storageService.headObject(key)).exists, false, key);
  }

  const queued = await database.query(
    `select 1 from pending_file_deletions where envelope_id = $1`,
    [envelope.envelopeId],
  );

  assert.equal(queued.rowCount, 0);

  const placement = await getEmeteraiPlacement(envelope.envelopeId, database);

  assert.equal(placement?.serialNumber, serialNumber);
  assert.ok(placement?.stampedAt);
  assert.equal(placement?.attemptStartedAt, null);
  assert.equal(placement?.lastError, null);
  assert.equal(placement?.attempts, 1);
  assert.match(placement?.unstampedPdfSha256 ?? "", /^[0-9a-f]{64}$/);
  assert.notEqual(placement?.unstampedPdfSha256, row.signed_pdf_sha256);

  // It is in the audit trail, which still checks out.
  const affixed = await eventsOf(envelope.envelopeId, "emeterai_affixed");

  assert.equal(affixed.length, 1);
  assert.equal(affixed[0]?.serialNumber, serialNumber);
  assert.equal(affixed[0]?.signedPdfSha256, row.signed_pdf_sha256);
  assert.equal(affixed[0]?.unstampedPdfSha256, placement?.unstampedPdfSha256);
  assert.equal(
    (await verifyAuditChain(envelope.envelopeId, database)).ok,
    true,
  );

  // Everyone is sent the document with the e-Meterai on it.
  const emails = completionEmails();

  assert.ok(emails.length >= 2);

  const attached = emails.map(attachedSignedPdf).filter(Boolean);

  assert.ok(attached.length >= 1);

  for (const content of attached) {
    assert.equal(sha256(content!), row.signed_pdf_sha256);
  }

  // The Verify page knows the file, and a copy from before the e-Meterai.
  for (const hash of [row.signed_pdf_sha256, placement!.unstampedPdfSha256!]) {
    const verified = await verifyDocumentHash(hash, database);

    assert.equal(verified.match, true);
    assert.equal(verified.match && verified.fileKind, "signed-document");
  }
});

test("a placeholder envelope gets its e-Meterai the same way", async () => {
  const envelope = await createEnvelope("placeholder");

  await sign(envelope);

  const placement = await getEmeteraiPlacement(envelope.envelopeId, database);

  assert.ok(placement?.stampedAt);
  assert.equal(
    (await eventsOf(envelope.envelopeId, "emeterai_affixed")).length,
    1,
  );
});

test("an envelope without an e-Meterai never reaches Peruri", async () => {
  for (const mode of ["no-placement", null] as const) {
    const envelope = await createEnvelope(mode);

    await sign(envelope);

    const row = await envelopeRow(envelope.envelopeId);

    assert.equal(row.status, "completed");
    assert.equal(
      row.signed_pdf_key,
      buildEnvelopeSignedPdfKey({
        envelopeId: envelope.envelopeId,
        userId: envelope.userId,
      }),
    );
  }

  assert.deepEqual(peruri.state.calls, []);
  assert.ok(completionEmails().length >= 4);
});

test("out of quota: the signature stands, and the sender can try again", async () => {
  const envelope = await createEnvelope("after");

  peruri.state.quota = 0;
  // The signer's own submission does not fail.
  await sign(envelope);

  const identity = {
    envelopeId: envelope.envelopeId,
    userId: envelope.userId,
  };
  const before = await envelopeRow(envelope.envelopeId);

  assert.equal(before.status, "completed");
  assert.equal(before.signed_pdf_key, buildEnvelopeSignedPdfKey(identity));
  assert.equal(
    (await storageService.headObject(buildEnvelopeStampedPdfKey(identity)))
      .exists,
    false,
  );

  const failed = await getEmeteraiPlacement(envelope.envelopeId, database);

  assert.equal(failed?.stampedAt, null);
  assert.equal(failed?.serialNumber, null);
  assert.equal(failed?.lastErrorCode, "93");
  assert.ok(failed?.lastError);
  assert.equal(failed?.attemptStartedAt, null);
  assert.equal(failed?.attempts, 1);
  assert.deepEqual(await eventsOf(envelope.envelopeId, "emeterai_affixed"), []);
  // The finished document does not exist yet, so nobody is sent one.
  assert.deepEqual(completionEmails(), []);

  // Still out of quota.
  const again = await retryEmeteraiForEnvelope(
    envelope.userId,
    envelope.envelopeId,
    { database, emailService, emeterai: { env: peruri.env }, storageService },
  );

  assert.equal(again.status, "failed");
  assert.equal(again.status === "failed" && again.code, "93");
  assert.deepEqual(completionEmails(), []);

  // Topped up.
  peruri.state.quota = 1;

  const outcome = await retryEmeteraiForEnvelope(
    envelope.userId,
    envelope.envelopeId,
    { database, emailService, emeterai: { env: peruri.env }, storageService },
  );

  assert.equal(outcome.status, "affixed");

  const row = await envelopeRow(envelope.envelopeId);
  const placement = await getEmeteraiPlacement(envelope.envelopeId, database);

  assert.equal(row.signed_pdf_key, buildEnvelopeStampedPdfKey(identity));
  assert.equal(placement?.attempts, 3);
  assert.equal(placement?.lastError, null);
  assert.equal(placement?.unstampedPdfSha256, before.signed_pdf_sha256);
  assert.ok(completionEmails().length >= 2);
  assert.equal(
    sha256(completionEmails().map(attachedSignedPdf).find(Boolean)!),
    row.signed_pdf_sha256,
  );

  // Nothing more to affix.
  assert.deepEqual(
    await retryEmeteraiForEnvelope(envelope.userId, envelope.envelopeId, {
      database,
      emailService,
      emeterai: { env: peruri.env },
      storageService,
    }),
    { status: "not-needed" },
  );
});

test("a try that failed after the serial number was made carries on with that serial number", async () => {
  const envelope = await createEnvelope("after");

  peruri.state.failures = { stamp: 1 };
  await sign(envelope);

  const failed = await getEmeteraiPlacement(envelope.envelopeId, database);
  const serialNumber = peruri.state.serialNumbers.at(-1)!;

  // One e-Meterai is used, and the serial number is kept.
  assert.equal(peruri.state.quota, 9);
  assert.equal(failed?.stampedAt, null);
  assert.equal(failed?.serialNumber, serialNumber);
  assert.equal(failed?.lastErrorCode, "97");

  peruri.state.calls.length = 0;

  const outcome = await retryEmeteraiForEnvelope(
    envelope.userId,
    envelope.envelopeId,
    { database, emailService, emeterai: { env: peruri.env }, storageService },
  );

  assert.equal(outcome.status, "affixed");
  assert.equal(
    outcome.status === "affixed" && outcome.serialNumber,
    serialNumber,
  );
  // No second upload, and no second serial number.
  assert.deepEqual(peruri.state.calls, ["login", "stamp", "download"]);
  assert.equal(peruri.state.quota, 9);
  assert.equal(peruri.state.stampRequests.at(-1)?.refToken, serialNumber);
});

test("only one try runs at a time, and a try that died is taken over", async () => {
  const envelope = await createEnvelope("after");

  peruri.state.quota = 0;
  await sign(envelope);
  peruri.state.quota = 5;

  // Another try holds it.
  assert.ok(await claimEmeteraiAttempt(envelope.envelopeId, database));
  peruri.state.calls.length = 0;
  assert.deepEqual(
    await retryEmeteraiForEnvelope(envelope.userId, envelope.envelopeId, {
      database,
      emailService,
      emeterai: { env: peruri.env },
      storageService,
    }),
    { status: "busy" },
  );
  assert.deepEqual(peruri.state.calls, []);
  await assert.rejects(
    finishEnvelopeWithoutEmeterai(envelope.userId, envelope.envelopeId, {
      database,
      emailService,
      storageService,
    }),
    (error: unknown) =>
      error instanceof SigningMutationError && error.statusCode === 409,
  );

  // It never finished: after a while its claim no longer holds.
  await database.query(
    `update envelope_emeterai set attempt_started_at = $2 where envelope_id = $1`,
    [
      envelope.envelopeId,
      Math.floor(Date.now() / 1000) - EMETERAI_ATTEMPT_LEASE_SECONDS - 1,
    ],
  );

  const outcome = await retryEmeteraiForEnvelope(
    envelope.userId,
    envelope.envelopeId,
    { database, emailService, emeterai: { env: peruri.env }, storageService },
  );

  assert.equal(outcome.status, "affixed");
});

test("the sender can finish without the e-Meterai", async () => {
  const envelope = await createEnvelope("after");

  peruri.state.quota = 0;
  await sign(envelope);
  assert.deepEqual(completionEmails(), []);

  const before = await envelopeRow(envelope.envelopeId);

  await finishEnvelopeWithoutEmeterai(envelope.userId, envelope.envelopeId, {
    database,
    emailService,
    storageService,
  });

  const placement = await getEmeteraiPlacement(envelope.envelopeId, database);
  const row = await envelopeRow(envelope.envelopeId);

  assert.ok(placement?.skippedAt);
  assert.equal(placement?.stampedAt, null);
  // The signed document is the one made when the signer signed.
  assert.deepEqual(row, before);
  assert.equal(
    (await eventsOf(envelope.envelopeId, "emeterai_skipped")).length,
    1,
  );
  assert.equal(
    (await verifyAuditChain(envelope.envelopeId, database)).ok,
    true,
  );
  assert.ok(completionEmails().length >= 2);
  assert.equal(
    sha256(completionEmails().map(attachedSignedPdf).find(Boolean)!),
    row.signed_pdf_sha256,
  );

  // It is over: no e-Meterai is used for it later.
  peruri.state.quota = 5;
  peruri.state.calls.length = 0;
  assert.deepEqual(
    await retryEmeteraiForEnvelope(envelope.userId, envelope.envelopeId, {
      database,
      emailService,
      emeterai: { env: peruri.env },
      storageService,
    }),
    { status: "not-needed" },
  );
  assert.deepEqual(peruri.state.calls, []);
  await assert.rejects(
    finishEnvelopeWithoutEmeterai(envelope.userId, envelope.envelopeId, {
      database,
      emailService,
      storageService,
    }),
    (error: unknown) =>
      error instanceof SigningMutationError && error.statusCode === 409,
  );
});

test("only the sender, and only once everyone has signed", async () => {
  const envelope = await createEnvelope("after");
  const options = {
    database,
    emailService,
    emeterai: { env: peruri.env },
    storageService,
  };

  // Not signed yet.
  await assert.rejects(
    retryEmeteraiForEnvelope(envelope.userId, envelope.envelopeId, options),
    (error: unknown) =>
      error instanceof SigningMutationError && error.statusCode === 409,
  );

  peruri.state.quota = 0;
  await sign(envelope);
  peruri.state.quota = 5;

  for (const act of [retryEmeteraiForEnvelope, finishEnvelopeWithoutEmeterai]) {
    await assert.rejects(
      act(randomUUID(), envelope.envelopeId, options),
      (error: unknown) =>
        error instanceof SigningMutationError && error.statusCode === 404,
    );
  }

  assert.equal(
    (await getEmeteraiPlacement(envelope.envelopeId, database))?.stampedAt,
    null,
  );
});

test("when the account is taken off the install, the try fails with a reason", async () => {
  const envelope = await createEnvelope("after");

  await submitSigningForToken(
    envelope.token,
    {
      clientTimezoneOffsetMinutes: 0,
      fields: [
        {
          fieldId: envelope.fieldId,
          inputMethod: "typed",
          type: "signature",
          value: "Riley Recipient",
        },
      ],
    },
    { database, emailService, emeterai: { env: {} }, storageService },
  );

  const placement = await getEmeteraiPlacement(envelope.envelopeId, database);

  assert.equal((await envelopeRow(envelope.envelopeId)).status, "completed");
  assert.equal(placement?.stampedAt, null);
  assert.match(placement?.lastError ?? "", /not set up/);
  assert.deepEqual(peruri.state.calls, []);
});
