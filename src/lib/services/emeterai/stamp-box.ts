import { PDFDocument } from "pdf-lib";

import { normalizedRectToPdfRect } from "../../utils/pdf-coords.ts";
import {
  displayedRectToUserSpaceBox,
  fieldOnDisplayedPage,
  getDisplayedPageGeometry,
  type StoredPageSize,
} from "../pdf-page-geometry.ts";
import type { StampBox } from "./client.ts";
import type { EmeteraiPlacement } from "./placement.ts";

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Where the e-Meterai goes in this PDF, in the page's own coordinates
 * (points, origin bottom-left, y up), for Peruri's stamp call.
 *
 * Worked out from the page as it is in the file, the same way a signer's
 * field value is placed, so a page that is turned or cropped gets the
 * e-Meterai where the sender put it on screen.
 *
 * NOTE: Peruri's sample stamp body has visLLY > visURY, which may mean it
 * measures y from the top. That cannot be confirmed until a live On-Cloud
 * stamp works. If so, the fix is here: send (page height - y) instead.
 */
export async function emeteraiStampBoxForPdf(
  pdf: Uint8Array,
  placement: Pick<EmeteraiPlacement, "height" | "page" | "width" | "x" | "y">,
  storedPage: Pick<StoredPageSize, "heightPt" | "widthPt"> | undefined,
): Promise<StampBox> {
  const document = await PDFDocument.load(pdf, { updateMetadata: false });

  if (placement.page > document.getPageCount()) {
    throw new Error(
      `The e-Meterai is on page ${String(placement.page)}, which this document does not have.`,
    );
  }

  const page = document.getPage(placement.page - 1);
  const geometry = getDisplayedPageGeometry(page);
  const rect = fieldOnDisplayedPage(
    {
      height: placement.height,
      width: placement.width,
      x: placement.x,
      y: placement.y,
    },
    storedPage,
    geometry,
  );
  const box = displayedRectToUserSpaceBox(
    normalizedRectToPdfRect(rect, geometry),
    geometry,
  );

  return {
    page: placement.page,
    visLLX: round(Math.min(box.left, box.right)),
    visLLY: round(Math.min(box.bottom, box.top)),
    visURX: round(Math.max(box.left, box.right)),
    visURY: round(Math.max(box.bottom, box.top)),
  };
}
