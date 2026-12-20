import { z } from "zod";

import { getDb, queryOne, type DbExecutor } from "../../db/connection.ts";
import { idSchema, unixTimestampSchema } from "../../schemas/common.ts";
import { EMETERAI_MODES, type EmeteraiMode } from "./config.ts";
import {
  emeteraiPlacementSchema,
  type EmeteraiPlacement,
} from "./placement.ts";

// Loads and saves the per-envelope e-Meterai placement in its own table, so
// the feature stays off the envelope row and the signer-field paths.

export const emeteraiPlacementRecordSchema = emeteraiPlacementSchema
  .omit({ envelopeId: true })
  .extend({
    /** A try to affix it is under way since then, or null. */
    attemptStartedAt: unixTimestampSchema.nullable(),
    /** How many times affixing it has been tried. */
    attempts: z.number().int().nonnegative(),
    createdAt: unixTimestampSchema,
    envelopeId: idSchema,
    /** Why the last try failed, in words for the sender, or null. */
    lastError: z.string().nullable(),
    /** Peruri's code for that failure, when it gave one. */
    lastErrorCode: z.string().nullable(),
    /** When it is affixed, fixed when the envelope was sent. Null in a draft. */
    mode: z
      .enum(EMETERAI_MODES as [EmeteraiMode, ...EmeteraiMode[]])
      .nullable(),
    /** Peruri's id for the uploaded file the serial number was made for. */
    peruriFileId: z.string().nullable(),
    /** Peruri's name for the serial number's QR image. */
    qrFilename: z.string().nullable(),
    /**
     * Peruri's serial number. Set as soon as Peruri makes it, which uses one
     * e-Meterai from the quota; the document carries it once stampedAt is set.
     */
    serialNumber: z.string().min(1).nullable(),
    /** The sender finished the envelope without the e-Meterai, then. */
    skippedAt: unixTimestampSchema.nullable(),
    stampedAt: unixTimestampSchema.nullable(),
    /** The signed PDF's SHA-256 before the e-Meterai went on it. */
    unstampedPdfSha256: z.string().nullable(),
    /** Which document the serial number's upload was: see stampPdfThroughPeruri. */
    uploadFingerprint: z.string().nullable(),
    updatedAt: unixTimestampSchema,
  });

export type EmeteraiPlacementRecord = z.infer<
  typeof emeteraiPlacementRecordSchema
>;

const SELECT_COLUMNS = `
  envelope_id AS "envelopeId",
  page,
  x,
  y,
  width,
  height,
  doc_type AS "documentType",
  doc_type_name AS "documentTypeName",
  mode,
  serial_number AS "serialNumber",
  peruri_file_id AS "peruriFileId",
  qr_filename AS "qrFilename",
  stamped_at AS "stampedAt",
  skipped_at AS "skippedAt",
  attempt_started_at AS "attemptStartedAt",
  attempts,
  last_error AS "lastError",
  last_error_code AS "lastErrorCode",
  unstamped_pdf_sha256 AS "unstampedPdfSha256",
  upload_fingerprint AS "uploadFingerprint",
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`;

export async function getEmeteraiPlacement(
  envelopeId: string,
  db: DbExecutor = getDb(),
): Promise<EmeteraiPlacementRecord | null> {
  const row = await queryOne(
    db,
    `SELECT ${SELECT_COLUMNS}
       FROM public.envelope_emeterai
      WHERE envelope_id = $1`,
    [envelopeId],
  );

  return row ? emeteraiPlacementRecordSchema.parse(row) : null;
}

/**
 * Stores the placement for an envelope, replacing any earlier one. The serial
 * number and stamped time are left untouched (a draft has none yet); moving
 * the box in a draft before sending does not disturb them.
 */
export async function saveEmeteraiPlacement(
  envelopeId: string,
  placement: EmeteraiPlacement,
  db: DbExecutor = getDb(),
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);

  await db.query(
    `INSERT INTO public.envelope_emeterai
       (envelope_id, page, x, y, width, height, doc_type, doc_type_name,
        created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
     ON CONFLICT (envelope_id) DO UPDATE SET
       page = excluded.page,
       x = excluded.x,
       y = excluded.y,
       width = excluded.width,
       height = excluded.height,
       doc_type = excluded.doc_type,
       doc_type_name = excluded.doc_type_name,
       updated_at = excluded.updated_at`,
    [
      envelopeId,
      placement.page,
      placement.x,
      placement.y,
      placement.width,
      placement.height,
      placement.documentType,
      placement.documentTypeName,
      now,
    ],
  );
}

export async function deleteEmeteraiPlacement(
  envelopeId: string,
  db: DbExecutor = getDb(),
): Promise<void> {
  await db.query(
    `DELETE FROM public.envelope_emeterai WHERE envelope_id = $1`,
    [envelopeId],
  );
}

/**
 * Fixes the mode an envelope's e-Meterai is affixed under, when the envelope
 * is sent. Returns false, and does nothing, when the envelope has no
 * placement.
 */
export async function setEmeteraiModeForEnvelope(
  envelopeId: string,
  mode: EmeteraiMode,
  db: DbExecutor = getDb(),
): Promise<boolean> {
  const result = await db.query(
    `UPDATE public.envelope_emeterai
        SET mode = $2, updated_at = $3
      WHERE envelope_id = $1`,
    [envelopeId, mode, Math.floor(Date.now() / 1000)],
  );

  return result.rowCount === 1;
}

/**
 * How long a try may run before another may take over from it: longer than
 * every call to Peruri timing out one after another.
 */
export const EMETERAI_ATTEMPT_LEASE_SECONDS = 5 * 60;

/**
 * Claims the right to try affixing the e-Meterai, so two tries never run at
 * once (each could make its own serial number). Returns the placement as it
 * is now, or null when there is nothing to do: no placement, already
 * affixed, or another try is under way.
 */
export async function claimEmeteraiAttempt(
  envelopeId: string,
  db: DbExecutor = getDb(),
  now: number = Math.floor(Date.now() / 1000),
): Promise<EmeteraiPlacementRecord | null> {
  const row = await queryOne(
    db,
    `UPDATE public.envelope_emeterai
        SET attempt_started_at = $2,
            attempts = attempts + 1,
            updated_at = $2
      WHERE envelope_id = $1
        AND stamped_at IS NULL
        AND skipped_at IS NULL
        AND (attempt_started_at IS NULL OR attempt_started_at <= $3)
      RETURNING ${SELECT_COLUMNS}`,
    [envelopeId, now, now - EMETERAI_ATTEMPT_LEASE_SECONDS],
  );

  return row ? emeteraiPlacementRecordSchema.parse(row) : null;
}

/**
 * Keeps the serial number Peruri just made, with what is needed to carry on
 * from it. Written at once, on its own: the e-Meterai is already paid for.
 */
export async function saveEmeteraiSerialNumber(
  envelopeId: string,
  serial: {
    peruriFileId: string;
    qrFilename: string;
    serialNumber: string;
    /** Which document was uploaded for it. */
    uploadFingerprint: string;
  },
  db: DbExecutor = getDb(),
): Promise<void> {
  await db.query(
    `UPDATE public.envelope_emeterai
        SET serial_number = $2,
            peruri_file_id = $3,
            qr_filename = $4,
            upload_fingerprint = $6,
            updated_at = $5
      WHERE envelope_id = $1`,
    [
      envelopeId,
      serial.serialNumber,
      serial.peruriFileId,
      serial.qrFilename,
      Math.floor(Date.now() / 1000),
      serial.uploadFingerprint,
    ],
  );
}

/**
 * Ends a try without a verdict: what it did so far (a serial number, say)
 * stays, and another try may start.
 */
export async function releaseEmeteraiAttempt(
  envelopeId: string,
  db: DbExecutor = getDb(),
): Promise<void> {
  await db.query(
    `UPDATE public.envelope_emeterai
        SET attempt_started_at = NULL, updated_at = $2
      WHERE envelope_id = $1`,
    [envelopeId, Math.floor(Date.now() / 1000)],
  );
}

/**
 * Gives up on an e-Meterai that could not be affixed: the envelope is
 * finished without it. True when this call is the one that did so; false
 * when there was nothing to give up (affixed, given up before, a try under
 * way, or no placement).
 */
export async function skipEmeterai(
  envelopeId: string,
  db: DbExecutor = getDb(),
  now: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  const result = await db.query(
    `UPDATE public.envelope_emeterai
        SET skipped_at = $2, updated_at = $2
      WHERE envelope_id = $1
        AND stamped_at IS NULL
        AND skipped_at IS NULL
        AND (attempt_started_at IS NULL OR attempt_started_at <= $3)`,
    [envelopeId, now, now - EMETERAI_ATTEMPT_LEASE_SECONDS],
  );

  return result.rowCount === 1;
}

/** Ends a try that failed, with the reason for the sender to read. */
export async function recordEmeteraiFailure(
  envelopeId: string,
  failure: { code: string | null; message: string },
  db: DbExecutor = getDb(),
): Promise<void> {
  await db.query(
    `UPDATE public.envelope_emeterai
        SET attempt_started_at = NULL,
            last_error = $2,
            last_error_code = $3,
            updated_at = $4
      WHERE envelope_id = $1`,
    [envelopeId, failure.message, failure.code, Math.floor(Date.now() / 1000)],
  );
}

/**
 * Ends a try that worked: the document carries the e-Meterai. Does nothing
 * when the envelope has no placement row.
 */
export async function recordEmeteraiStamp(
  envelopeId: string,
  stamp: {
    serialNumber: string;
    stampedAt: number;
    unstampedPdfSha256?: string | null;
  },
  db: DbExecutor = getDb(),
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);

  await db.query(
    `UPDATE public.envelope_emeterai
        SET serial_number = $2,
            stamped_at = $3,
            unstamped_pdf_sha256 = coalesce($5, unstamped_pdf_sha256),
            attempt_started_at = NULL,
            last_error = NULL,
            last_error_code = NULL,
            updated_at = $4
      WHERE envelope_id = $1`,
    [
      envelopeId,
      stamp.serialNumber,
      stamp.stampedAt,
      now,
      stamp.unstampedPdfSha256 ?? null,
    ],
  );
}
