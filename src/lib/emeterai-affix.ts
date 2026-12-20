import { randomUUID } from "node:crypto";

import {
  getDb,
  queryOne,
  withTransaction,
  type DbExecutor,
  type DbPool,
} from "./db/connection.ts";
import { deletePendingFile, queueFileDeletions } from "./retention.ts";
import type { AuditEventRecord, EnvelopeRecord } from "./schemas/envelope.ts";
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
import { sha256Hex } from "./services/pdf-seal.ts";
import {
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
 * When an earlier try already made a serial number, this carries on from
 * it. Otherwise the serial number is saved the moment Peruri makes it, on
 * its own, before the stamp call: by then it is paid for.
 */
export async function stampPdfThroughPeruri(
  input: {
    envelope: { id: string; sentAt?: number | null; title: string };
    pdf: Uint8Array;
    placement: EmeteraiPlacementRecord;
    storedPage: { heightPt: number; widthPt: number } | undefined;
  },
  { config, database, fetch }: EmeteraiStampDeps,
): Promise<{ serialNumber: string; stampedPdf: Uint8Array }> {
  const { envelope, pdf, placement } = input;

  if (pdf.byteLength > EMETERAI_MAX_PDF_BYTES) {
    throw new EmeteraiAffixError(
      "The document is larger than 10 MB, the most the e-Meterai service takes.",
    );
  }

  const box = await emeteraiStampBoxForPdf(pdf, placement, input.storedPage);
  const client = createEmeteraiClient(config, fetch ? { fetch } : {});
  const resume =
    placement.serialNumber && placement.peruriFileId && placement.qrFilename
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
