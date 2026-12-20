import { z } from "zod";

import {
  idSchema,
  normalizedCoordinateSchema,
  normalizedSizeSchema,
} from "../../schemas/common.ts";
import {
  normalizedRectToPdfRect,
  type NormalizedFieldRect,
} from "../../utils/pdf-coords.ts";
import type { StampBox } from "./client.ts";

// Where the e-Meterai goes on an envelope. Modelled on the envelope, not as a
// signer field: it has no signer and nobody fills it in, so it stays out of
// the signer-field system and its signing/validation paths. One per envelope.

export const emeteraiPlacementSchema = z.object({
  /** Tax code of the document type (`namadoc`), e.g. "4b". From listDocumentTypes. */
  documentType: z.string().trim().min(1).max(8),
  envelopeId: idSchema.optional(),
  height: normalizedSizeSchema,
  /** 1-based page the stamp sits on. */
  page: z.number().int().positive(),
  width: normalizedSizeSchema,
  /** Top-left corner, as a fraction of the page (same frame as signer fields). */
  x: normalizedCoordinateSchema,
  y: normalizedCoordinateSchema,
});

export type EmeteraiPlacement = z.infer<typeof emeteraiPlacementSchema>;

/**
 * A sensible default box for a fresh placement: a roughly meterai-sized square
 * near the top-left of the page. The editor moves and resizes it from here.
 */
export const DEFAULT_EMETERAI_BOX: NormalizedFieldRect = {
  height: 0.12,
  width: 0.18,
  x: 0.08,
  y: 0.08,
};

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Turns a placement into Peruri's visible stamp box (PDF points) for the
 * stamp call. Uses the same normalized-rect-to-PDF mapping as field stamping,
 * so the meterai lands where the sender dropped it.
 *
 * Coordinates are emitted in the PDF standard frame: origin bottom-left, y up,
 * so visURY > visLLY.
 *
 * NOTE: Peruri's sample stamp body has visLLY > visURY, which points to a
 * top-left / y-down convention instead. This cannot be confirmed until a live
 * On-Cloud staging stamp succeeds (test account is not On-Cloud-enabled yet).
 * If y-down turns out correct, swap `bottom`/`top` below — nothing else changes.
 */
export function placementToStampBox(
  placement: Pick<EmeteraiPlacement, "height" | "page" | "width" | "x" | "y">,
  page: { heightPt: number; widthPt: number },
): StampBox {
  const rect = normalizedRectToPdfRect(
    {
      height: placement.height,
      width: placement.width,
      x: placement.x,
      y: placement.y,
    },
    page,
  );
  const left = rect.xPt;
  const bottom = rect.yPt;
  const right = rect.xPt + rect.widthPt;
  const top = rect.yPt + rect.heightPt;

  return {
    page: placement.page,
    visLLX: round(left),
    visLLY: round(bottom),
    visURX: round(right),
    visURY: round(top),
  };
}
