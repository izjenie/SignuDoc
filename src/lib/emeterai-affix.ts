import { randomUUID } from "node:crypto";

import {
  getDb,
  queryOne,
  withTransaction,
  type DbExecutor,
  type DbPool,
} from "./db/connection.ts";
import { deletePendingFile, queueFileDeletions } from "./retention.ts";
import { PDFDocument } from "pdf-lib";

import type { AuditEventRecord, EnvelopeRecord } from "./schemas/envelope.ts";
import type { FieldRecord } from "./schemas/field.ts";
import type { SignerRecord } from "./schemas/signer.ts";
import {
  listAuditEventsForEnvelope,
  lockEnvelopeAuditChain,
  recordAuditEvent,
} from "./services/audit.ts";
import {
  createEmeteraiClient,
  type FetchLike,
} from "./services/emeterai/client.ts";
import {
  readEmeteraiConfig,
  type EmeteraiConfig,
} from "./services/emeterai/config.ts";
import {
  EmeteraiError,
  EmeteraiTransportError,
} from "./services/emeterai/errors.ts";
import { stampDocument } from "./services/emeterai/index.ts";
import { emeteraiStampBoxForPdf } from "./services/emeterai/stamp-box.ts";
import {
  claimEmeteraiAttempt,
  getEmeteraiPlacement,
  recordEmeteraiFailure,
  recordEmeteraiStamp,
  releaseEmeteraiAttempt,
  saveEmeteraiSerialNumber,
  type EmeteraiPlacementRecord,
} from "./services/emeterai/store.ts";
import {
  loadInstallSealer,
  storeEnvelopeCertificatePdf,
  storeRecipientEnvelopeCertificatePdf,
  type CertificateCopyRecipient,
  type PdfSealer,
} from "./services/pdf-finalize.ts";
import { PdfUpdateError, readTrailer } from "./services/pdf-incremental.ts";
import type { StoredPageSize } from "./services/pdf-page-geometry.ts";
import {
  prepareRevisionZero,
  prepareSealedFieldsRevision,
} from "./services/pdf-revision.ts";
import { sha256Hex } from "./services/pdf-seal.ts";
import type { RevisionSealer } from "./services/seal-identity.ts";
import {
  buildEnvelopeEmeteraiBaseKey,
  buildEnvelopeStampedCertificateKey,
  buildEnvelopeStampedPdfKey,
  getRecipientCertificateKey,
} from "./services/storage-keys.ts";
import {
  createStorageService,
  type StorageService,
} from "./services/storage.ts";
import type { EnvSource } from "./utils/env.ts";

// Putting the e-Meterai on a document through Peruri.
//
// Peruri's calls are slow and can fail, and one of them (making the serial
// number) uses an e-Meterai from the quota for good. So:
//
// * nothing here runs inside a database transaction that holds an envelope
//   or its audit trail: a signer's own submission never waits on Peruri;
// * only one try runs for an envelope at a time, and a try that failed
//   after the serial number was made carries on from that serial number;
// * the files are swapped the way they were made: stored first under keys
//   of their own, then the envelope pointed at them, then the old ones
//   deleted. A try that stops half-way leaves the envelope as it was.

/** Stamp duty on a document, in rupiah (UU 10/2020). Sent as `nilaidoc`. */
const STAMP_DUTY_RUPIAH = "10000";

/** The largest file Peruri's upload takes. */
export const EMETERAI_MAX_PDF_BYTES = 10 * 1024 * 1024;

const jakartaDate = new Intl.DateTimeFormat("en-CA", {
  day: "2-digit",
  month: "2-digit",
  timeZone: "Asia/Jakarta",
  year: "numeric",
});

/** The date in Jakarta, as Peruri wants it: YYYY-MM-DD. */
export function formatEmeteraiDocumentDate(unixSeconds: number): string {
  return jakartaDate.format(new Date(unixSeconds * 1000));
}

/** The document's reference for Peruri (`nodoc`): its title, kept short. */
export function buildEmeteraiDocumentNumber(envelope: {
  id: string;
  title: string;
}): string {
  const title = envelope.title.replace(/\s+/g, " ").trim().slice(0, 100);

  return title.length > 0 ? title : envelope.id;
}

/** Why a try failed, in words for the sender, with Peruri's code if any. */
export class EmeteraiAffixError extends Error {
  readonly code: string | null;

  constructor(message: string, code: string | null = null) {
    super(message);
    this.name = "EmeteraiAffixError";
    this.code = code;
  }
}

function describeFailure(error: unknown): {
  code: string | null;
  message: string;
} {
  if (error instanceof EmeteraiAffixError) {
    return { code: error.code, message: error.message };
  }

  if (error instanceof EmeteraiError) {
    return { code: error.code, message: error.message };
  }

  if (error instanceof EmeteraiTransportError) {
    return {
      code: null,
      message: `The e-Meterai service could not be reached. ${error.message}`,
    };
  }

  return {
    code: null,
    message: "The e-Meterai could not be affixed because of an error here.",
  };
}

function isPdf(bytes: Uint8Array): boolean {
  // "%PDF-" within the first kilobyte, as readers allow.
  const head = Buffer.from(bytes.subarray(0, 1024)).toString("latin1");

  return head.includes("%PDF-");
}

export type EmeteraiStampDeps = {
  config: EmeteraiConfig;
  database: DbExecutor;
  fetch?: FetchLike;
};

/**
 * Sends one document through Peruri and returns it with the e-Meterai on.
 * The caller holds the claim on the envelope's placement.
 *
 * When an earlier try already made a serial number for this same document,
 * this carries on from it. Otherwise the serial number is saved the moment
 * Peruri makes it, on its own, before the stamp call: by then it is paid
 * for.
 *
 * `fingerprint` says which document this is. Peruri makes a serial number
 * for one uploaded file, so a serial number kept from an earlier try is
 * used only when that try uploaded this document; for any other document
 * a new one is made, and the old one is lost.
 */
export async function stampPdfThroughPeruri(
  input: {
    envelope: { id: string; sentAt?: number | null; title: string };
    fingerprint: string;
    pdf: Uint8Array;
    placement: EmeteraiPlacementRecord;
    storedPage: { heightPt: number; widthPt: number } | undefined;
  },
  { config, database, fetch }: EmeteraiStampDeps,
): Promise<{ serialNumber: string; stampedPdf: Uint8Array }> {
  const { envelope, fingerprint, pdf, placement } = input;

  if (pdf.byteLength > EMETERAI_MAX_PDF_BYTES) {
    throw new EmeteraiAffixError(
      "The document is larger than 10 MB, the most the e-Meterai service takes.",
    );
  }

  const box = await emeteraiStampBoxForPdf(pdf, placement, input.storedPage);
  const client = createEmeteraiClient(config, fetch ? { fetch } : {});
  const resume =
    placement.serialNumber &&
    placement.peruriFileId &&
    placement.qrFilename &&
    placement.uploadFingerprint === fingerprint
      ? {
          idFile: placement.peruriFileId,
          qrFilename: placement.qrFilename,
          serialNumber: placement.serialNumber,
        }
      : undefined;
  const { serialNumber, stampedPdf } = await stampDocument(client, {
    box,
    documentDate: formatEmeteraiDocumentDate(
      envelope.sentAt ?? Math.floor(Date.now() / 1000),
    ),
    documentNumber: buildEmeteraiDocumentNumber(envelope),
    documentType: placement.documentType,
    documentValue: STAMP_DUTY_RUPIAH,
    filename: `${envelope.id}.pdf`,
    onSerialNumber: (serial) =>
      saveEmeteraiSerialNumber(
        envelope.id,
        {
          peruriFileId: serial.idFile,
          qrFilename: serial.qrFilename,
          serialNumber: serial.serialNumber,
          uploadFingerprint: fingerprint,
        },
        database,
      ),
    pdf,
    resume,
  });

  if (!isPdf(stampedPdf)) {
    throw new EmeteraiAffixError(
      "The e-Meterai service did not give back a PDF.",
    );
  }

  return { serialNumber, stampedPdf };
}

export type EmeteraiAffixOutcome =
  /** This envelope has no e-Meterai waiting to be affixed. */
  | { status: "not-needed" }
  /** Another try is under way. */
  | { status: "busy" }
  | {
      status: "affixed";
      /** The recipients' certificate, made again for the new signed PDF. */
      recipientCertificate: Uint8Array;
      serialNumber: string;
      /** The signed PDF with the e-Meterai on it. */
      signedPdf: Uint8Array;
    }
  | { status: "failed"; code: string | null; message: string };

export type EmeteraiAffixOptions = {
  database?: DbPool;
  env?: EnvSource;
  fetch?: FetchLike;
  seal?: PdfSealer;
  storageService?: StorageService;
};

type CompletedEnvelopeFiles = {
  evidenceKey: string | null;
  signedPdfKey: string | null;
  signedPdfSha256: string | null;
  status: EnvelopeRecord["status"];
};

async function readCompletedFiles(
  envelopeId: string,
  database: DbExecutor,
  lock = false,
): Promise<CompletedEnvelopeFiles | null> {
  return queryOne<CompletedEnvelopeFiles>(
    database,
    `
      SELECT
        status,
        signed_pdf_key AS "signedPdfKey",
        signed_pdf_sha256 AS "signedPdfSha256",
        evidence_key AS "evidenceKey"
      FROM envelopes
      WHERE id = $1
      ${
        lock
          ? // The lock an UPDATE takes, not FOR UPDATE: storing an audit
            // event needs a share of this row for its foreign key.
            "FOR NO KEY UPDATE"
          : ""
      }
    `,
    [envelopeId],
  );
}

/**
 * Affixes the e-Meterai to an envelope everyone has signed (modes "after"
 * and "placeholder"): the signed PDF goes through Peruri, takes the place
 * of the one made when the last signer signed, and both certificates are
 * made again for it, with the e-Meterai in the audit trail.
 *
 * `envelope` and `signers` are as the certificates show them: the envelope
 * completed, every signer signed.
 *
 * Never throws for a failure to affix: that is an outcome, kept on the
 * placement for the sender to read and try again.
 */
export async function affixEmeteraiToCompletedEnvelope(
  input: {
    copyRecipients?: readonly CertificateCopyRecipient[];
    envelope: EnvelopeRecord;
    signers: SignerRecord[];
  },
  {
    database = getDb(),
    env = process.env,
    fetch,
    seal: givenSeal,
    storageService = createStorageService(),
  }: EmeteraiAffixOptions = {},
): Promise<EmeteraiAffixOutcome> {
  const envelopeId = input.envelope.id;
  const waiting = await getEmeteraiPlacement(envelopeId, database);

  if (
    !waiting ||
    (waiting.mode !== "after" && waiting.mode !== "placeholder") ||
    waiting.stampedAt !== null ||
    waiting.skippedAt !== null
  ) {
    return { status: "not-needed" };
  }

  const placement = await claimEmeteraiAttempt(envelopeId, database);

  if (!placement) {
    return { status: "busy" };
  }

  const storageIdentity = { envelopeId, userId: input.envelope.userId };
  const stampedKeys = [
    buildEnvelopeStampedPdfKey(storageIdentity),
    buildEnvelopeStampedCertificateKey({
      ...storageIdentity,
      audience: "internal",
    }),
    buildEnvelopeStampedCertificateKey({
      ...storageIdentity,
      audience: "recipient",
    }),
  ] as const;
  let storedNewFiles = false;

  try {
    const config = readEmeteraiConfig(env);

    if (!config) {
      throw new EmeteraiAffixError(
        "The e-Meterai account is not set up on this install any more.",
      );
    }

    const before = await readCompletedFiles(envelopeId, database);

    if (
      !before ||
      before.status !== "completed" ||
      !before.signedPdfKey ||
      !before.signedPdfSha256 ||
      !before.evidenceKey
    ) {
      throw new EmeteraiAffixError(
        "The e-Meterai is affixed once everyone has signed.",
      );
    }

    const signedPdf = (await storageService.getObject(before.signedPdfKey))
      .body;

    if (sha256Hex(signedPdf) !== before.signedPdfSha256) {
      throw new EmeteraiAffixError(
        "The stored signed document does not match its record, so it was not sent for an e-Meterai.",
      );
    }

    const storedPage = await queryOne<{ heightPt: number; widthPt: number }>(
      database,
      `
        SELECT width_pt AS "widthPt", height_pt AS "heightPt"
        FROM envelope_pages
        WHERE envelope_id = $1 AND page_number = $2
      `,
      [envelopeId, placement.page],
    );
    const { serialNumber, stampedPdf } = await stampPdfThroughPeruri(
      {
        envelope: input.envelope,
        fingerprint: before.signedPdfSha256,
        pdf: signedPdf,
        placement,
        storedPage: storedPage ?? undefined,
      },
      { config, database, fetch },
    );
    const stampedSha256 = sha256Hex(stampedPdf);
    // The seal's key and the install's name, read before the transaction:
    // sealing inside it then needs no second connection from the pool.
    const seal = givenSeal ?? (await loadInstallSealer());
    const stampedAt = Math.floor(Date.now() / 1000);
    const affixedEvent: AuditEventRecord = {
      actorEmail: null,
      actorType: "system",
      createdAt: stampedAt,
      envelopeId,
      event: "emeterai_affixed",
      id: randomUUID(),
      ipAddress: null,
      metadata: {
        documentType: placement.documentType,
        documentTypeName: placement.documentTypeName,
        page: placement.page,
        serialNumber,
        signedPdfSha256: stampedSha256,
        unstampedPdfSha256: before.signedPdfSha256,
      },
      userAgent: null,
    };

    storedNewFiles = true;

    const stored = await storageService.putObject({
      body: stampedPdf,
      contentType: "application/pdf",
      key: stampedKeys[0],
    });
    const replaced = [
      before.signedPdfKey,
      before.evidenceKey,
      getRecipientCertificateKey(before.evidenceKey),
    ].filter((key) => !(stampedKeys as readonly string[]).includes(key));

    const recipientCertificate = await withTransaction(async (tx) => {
      const now = await readCompletedFiles(envelopeId, tx, true);

      // Checked with the envelope held: the file sent to Peruri is still
      // the envelope's signed PDF.
      if (
        !now ||
        now.status !== "completed" ||
        now.signedPdfSha256 !== before.signedPdfSha256
      ) {
        throw new EmeteraiAffixError(
          "The envelope changed while the e-Meterai was being affixed.",
        );
      }

      // The audit trail the certificates show, read with the envelope and
      // its audit chain held, so an event recorded meanwhile is on them.
      await lockEnvelopeAuditChain(envelopeId, tx);

      const auditEvents = [
        ...(await listAuditEventsForEnvelope(envelopeId, tx)),
        affixedEvent,
      ];
      const certificate = await storeEnvelopeCertificatePdf(
        {
          auditEvents,
          certificate: { bucketName: stored.bucketName, key: stampedKeys[1] },
          copyRecipients: input.copyRecipients,
          envelope: input.envelope,
          signedPdfSha256: stampedSha256,
          signers: input.signers,
        },
        { seal, storageService },
      );
      const forRecipients = await storeRecipientEnvelopeCertificatePdf(
        {
          auditEvents,
          certificate: { bucketName: stored.bucketName, key: stampedKeys[2] },
          copyRecipients: input.copyRecipients,
          envelope: input.envelope,
          signedPdfSha256: stampedSha256,
          signers: input.signers,
        },
        { seal, storageService },
      );
      const updated = await tx.query(
        `
          UPDATE envelopes
          SET
            signed_pdf_key = $2,
            evidence_key = $3,
            signed_pdf_sha256 = $4,
            evidence_sha256 = $5,
            recipient_evidence_sha256 = $6,
            updated_at = $7
          WHERE id = $1
            AND status = 'completed'
        `,
        [
          envelopeId,
          stored.key,
          certificate.key,
          stampedSha256,
          certificate.sha256,
          forRecipients.sha256,
          stampedAt,
        ],
      );

      if (updated.rowCount !== 1) {
        throw new EmeteraiAffixError(
          "The envelope changed while the e-Meterai was being affixed.",
        );
      }

      await recordEmeteraiStamp(
        envelopeId,
        {
          serialNumber,
          stampedAt,
          unstampedPdfSha256: before.signedPdfSha256,
        },
        tx,
      );
      await recordAuditEvent(
        {
          actorEmail: affixedEvent.actorEmail,
          actorType: affixedEvent.actorType,
          createdAt: affixedEvent.createdAt,
          envelopeId,
          event: affixedEvent.event,
          id: affixedEvent.id,
          metadata: affixedEvent.metadata,
        },
        tx,
      );
      // The files made when the last signer signed, deleted once this has
      // committed. Queued here so that they still go if the deletion below
      // never runs.
      await queueFileDeletions(envelopeId, replaced, stampedAt, tx);

      return forRecipients.body;
    }, database);

    // The envelope points at the new files now: they are its own.
    storedNewFiles = false;

    for (const key of replaced) {
      // Logs and leaves the file queued when it cannot; never throws for
      // the file itself. Anything else must not undo an affixed e-Meterai.
      await deletePendingFile(key, database, storageService).catch(
        (error: unknown) => {
          console.error(
            `Failed to delete ${key}, replaced when the e-Meterai was affixed:`,
            error,
          );
        },
      );
    }

    return {
      recipientCertificate,
      serialNumber,
      signedPdf: stampedPdf,
      status: "affixed",
    };
  } catch (error) {
    const failure = describeFailure(error);

    if (
      !(error instanceof EmeteraiError) &&
      !(error instanceof EmeteraiTransportError) &&
      !(error instanceof EmeteraiAffixError)
    ) {
      console.error(
        `Failed to affix the e-Meterai for envelope ${envelopeId}:`,
        error,
      );
    }

    if (storedNewFiles) {
      await Promise.all(
        stampedKeys.map((key) =>
          storageService.deleteObject(key).catch(() => undefined),
        ),
      );
    }

    await recordEmeteraiFailure(envelopeId, failure, database).catch(
      (recordError: unknown) => {
        console.error(
          `Failed to record why the e-Meterai for envelope ${envelopeId} was not affixed:`,
          recordError,
        );
      },
    );

    return { status: "failed", ...failure };
  }
}

// --- Mode "before": affixed when the envelope is sent ----------------------
//
// The signers then see the document with its e-Meterai. What Peruri gives
// back carries Peruri's own signature, which any rewrite of the file would
// break, so that file is kept as it is (the envelope's "revision") and the
// signers' answers and the install's seal are added on top of it when the
// last of them signs.

/** What the send records, in its own transaction, once Peruri has stamped. */
export type EmeteraiBeforeSending = {
  /** The stamped document, stored: the envelope's revision. */
  base: { key: string; sha256: string };
  /** The placement as it was stamped. */
  placement: EmeteraiPlacementRecord;
  serialNumber: string;
};

/**
 * Affixes the e-Meterai to a draft that is about to be sent. Returns null
 * when the draft has none placed.
 *
 * On success the claim on the placement is still held: the send records
 * the stamp in its transaction (recordEmeteraiStamp ends the claim), or
 * calls `abandonEmeteraiBeforeSending` when it does not go through.
 *
 * Throws EmeteraiAffixError, with the reason kept on the placement.
 */
export async function affixEmeteraiBeforeSending(
  envelope: {
    id: string;
    sourcePdfHash: string;
    sourcePdfKey: string;
    title: string;
    userId: string;
  },
  sentAt: number,
  {
    database = getDb(),
    env = process.env,
    fetch,
    storageService = createStorageService(),
  }: Omit<EmeteraiAffixOptions, "seal"> = {},
): Promise<EmeteraiBeforeSending | null> {
  if (!(await getEmeteraiPlacement(envelope.id, database))) {
    return null;
  }

  const placement = await claimEmeteraiAttempt(envelope.id, database);

  if (!placement) {
    throw new EmeteraiAffixError(
      "This envelope's e-Meterai is being affixed right now. Try again in a moment.",
    );
  }

  const baseKey = buildEnvelopeEmeteraiBaseKey({
    envelopeId: envelope.id,
    userId: envelope.userId,
  });

  try {
    const config = readEmeteraiConfig(env);

    if (!config) {
      throw new EmeteraiAffixError(
        "The e-Meterai account is not set up on this install any more.",
      );
    }

    const source = (await storageService.getObject(envelope.sourcePdfKey)).body;

    if (sha256Hex(source) !== envelope.sourcePdfHash) {
      throw new EmeteraiAffixError(
        "The stored document does not match its record, so it was not sent for an e-Meterai.",
      );
    }

    // What every later revision is added to: see prepareRevisionZero.
    const unstamped = await prepareRevisionZero(source);
    const storedPage = await queryOne<{ heightPt: number; widthPt: number }>(
      database,
      `
        SELECT width_pt AS "widthPt", height_pt AS "heightPt"
        FROM envelope_pages
        WHERE envelope_id = $1 AND page_number = $2
      `,
      [envelope.id, placement.page],
    );
    const { serialNumber, stampedPdf } = await stampPdfThroughPeruri(
      {
        envelope: { id: envelope.id, sentAt, title: envelope.title },
        // The upload is made from the source alone, so the source says
        // which document it was. A serial number is registered with its
        // document type, so one made for another type is not used either.
        fingerprint: `source:${envelope.sourcePdfHash}:type:${placement.documentType}`,
        pdf: unstamped,
        placement,
        storedPage: storedPage ?? undefined,
      },
      { config, database, fetch },
    );

    await assertCanBeAddedTo(stampedPdf, unstamped);
    await storageService.putObject({
      body: stampedPdf,
      contentType: "application/pdf",
      key: baseKey,
    });

    return {
      base: { key: baseKey, sha256: sha256Hex(stampedPdf) },
      placement,
      serialNumber,
    };
  } catch (error) {
    const failure = describeFailure(error);

    if (
      !(error instanceof EmeteraiError) &&
      !(error instanceof EmeteraiTransportError) &&
      !(error instanceof EmeteraiAffixError)
    ) {
      console.error(
        `Failed to affix the e-Meterai for envelope ${envelope.id}:`,
        error,
      );
    }

    await recordEmeteraiFailure(envelope.id, failure, database).catch(
      () => undefined,
    );

    throw new EmeteraiAffixError(failure.message, failure.code);
  }
}

/**
 * The send did not go through after its e-Meterai was affixed: the stamped
 * file is dropped and the claim ended. The serial number stays on the
 * placement, so sending again does not use another e-Meterai.
 */
export async function abandonEmeteraiBeforeSending(
  envelopeId: string,
  stamped: EmeteraiBeforeSending,
  {
    database = getDb(),
    storageService = createStorageService(),
  }: { database?: DbExecutor; storageService?: StorageService } = {},
): Promise<void> {
  await storageService.deleteObject(stamped.base.key).catch(() => undefined);
  await releaseEmeteraiAttempt(envelopeId, database).catch(() => undefined);
}

/**
 * Checks that what Peruri gave back is the same document with something
 * added, in a form the signers' answers and the seal can be added to in
 * turn. Peruri's signature covers its file byte for byte, so a file that
 * would have to be rewritten cannot be used this way.
 */
async function assertCanBeAddedTo(
  stampedPdf: Uint8Array,
  unstamped: Uint8Array,
): Promise<void> {
  let pages: number;

  try {
    readTrailer(stampedPdf);
    pages = (
      await PDFDocument.load(stampedPdf, { updateMetadata: false })
    ).getPageCount();
  } catch (error) {
    if (!(error instanceof PdfUpdateError)) {
      console.error("The stamped document could not be read:", error);
    }

    throw new EmeteraiAffixError(
      "The e-Meterai service gave back a document that signatures cannot be added to. Ask an administrator to have the e-Meterai affixed after signing instead.",
    );
  }

  const expected = (
    await PDFDocument.load(unstamped, { updateMetadata: false })
  ).getPageCount();

  if (pages !== expected) {
    throw new EmeteraiAffixError(
      "The e-Meterai service gave back a different document.",
    );
  }
}

/**
 * The signed PDF of an envelope whose e-Meterai was affixed before
 * signing: the stamped document, with every signer's answers and the
 * install's seal added on top. Nothing in the stamped file is rewritten.
 */
export async function renderSignedPdfOnEmeteraiBase(
  input: {
    envelope: Pick<EnvelopeRecord, "id" | "revisionKey" | "revisionSha256">;
    fields: readonly FieldRecord[];
    pages: readonly StoredPageSize[];
  },
  {
    sealer,
    storageService = createStorageService(),
  }: { sealer: RevisionSealer; storageService?: StorageService },
): Promise<Uint8Array> {
  const { revisionKey, revisionSha256 } = input.envelope;

  if (!revisionKey || !revisionSha256) {
    throw new Error("This envelope has no document with an e-Meterai on it.");
  }

  const base = (await storageService.getObject(revisionKey)).body;

  if (sha256Hex(base) !== revisionSha256) {
    throw new Error(
      `The document with the e-Meterai stored for envelope ${input.envelope.id} has changed.`,
    );
  }

  return sealer.seal(
    await prepareSealedFieldsRevision(base, {
      fields: input.fields,
      pages: input.pages,
      signature: {
        ...sealer.signature(new Date()),
        // Its own name in each envelope: a document sealed this way once
        // and sent again must not end up with two fields of one name.
        fieldName: `SignuDocSeal-${input.envelope.id.replaceAll("-", "").slice(0, 12)}`,
      },
      storageService,
    }),
  );
}
