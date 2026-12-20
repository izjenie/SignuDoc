import { z } from "zod";

import { getDb, queryOne, type DbExecutor } from "../../db/connection.ts";
import { idSchema, unixTimestampSchema } from "../../schemas/common.ts";
import {
  emeteraiPlacementSchema,
  type EmeteraiPlacement,
} from "./placement.ts";

// Loads and saves the per-envelope e-Meterai placement in its own table, so
// the feature stays off the envelope row and the signer-field paths.

export const emeteraiPlacementRecordSchema = emeteraiPlacementSchema
  .omit({ envelopeId: true })
  .extend({
    createdAt: unixTimestampSchema,
    envelopeId: idSchema,
    /** Peruri's serial number, once the document has been stamped. */
    serialNumber: z.string().min(1).nullable(),
    stampedAt: unixTimestampSchema.nullable(),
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
  serial_number AS "serialNumber",
  stamped_at AS "stampedAt",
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
 * Records the serial number and time once Peruri has stamped the document.
 * Does nothing when the envelope has no placement row.
 */
export async function recordEmeteraiStamp(
  envelopeId: string,
  stamp: { serialNumber: string; stampedAt: number },
  db: DbExecutor = getDb(),
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);

  await db.query(
    `UPDATE public.envelope_emeterai
        SET serial_number = $2,
            stamped_at = $3,
            updated_at = $4
      WHERE envelope_id = $1`,
    [envelopeId, stamp.serialNumber, stamp.stampedAt, now],
  );
}
