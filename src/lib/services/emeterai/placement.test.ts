import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_EMETERAI_BOX,
  emeteraiPlacementSchema,
  placementToStampBox,
} from "./placement.ts";

test("placementToStampBox maps a normalized rect to PDF-point corners", () => {
  const box = placementToStampBox(
    { height: 0.1, page: 1, width: 0.2, x: 0.1, y: 0.1 },
    { heightPt: 792, widthPt: 612 },
  );

  // left = 0.1*612, width = 0.2*612 → right = 183.6; bottom = 792 - 0.2*792.
  assert.deepEqual(box, {
    page: 1,
    visLLX: 61.2,
    visLLY: 633.6,
    visURX: 183.6,
    visURY: 712.8,
  });
});

test("placementToStampBox keeps the lower-left below the upper-right (y up)", () => {
  const box = placementToStampBox(
    { ...DEFAULT_EMETERAI_BOX, page: 1 },
    { heightPt: 842, widthPt: 595 },
  );

  assert.ok(box.visURX > box.visLLX);
  assert.ok(box.visURY > box.visLLY);
});

test("placementToStampBox carries the page through", () => {
  const box = placementToStampBox(
    { height: 0.1, page: 3, width: 0.2, x: 0.1, y: 0.1 },
    { heightPt: 792, widthPt: 612 },
  );

  assert.equal(box.page, 3);
});

test("emeteraiPlacementSchema accepts a valid placement", () => {
  const parsed = emeteraiPlacementSchema.parse({
    documentType: "4b",
    height: 0.12,
    page: 1,
    width: 0.18,
    x: 0.08,
    y: 0.08,
  });

  assert.equal(parsed.documentType, "4b");
  assert.equal(parsed.page, 1);
});

test("emeteraiPlacementSchema rejects out-of-range and empty values", () => {
  assert.throws(() =>
    emeteraiPlacementSchema.parse({
      documentType: "4b",
      height: 0.1,
      page: 0,
      width: 0.1,
      x: 0.1,
      y: 0.1,
    }),
  );
  assert.throws(() =>
    emeteraiPlacementSchema.parse({
      documentType: "",
      height: 0.1,
      page: 1,
      width: 0.1,
      x: 1.5,
      y: 0.1,
    }),
  );
});
