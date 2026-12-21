import assert from "node:assert/strict";
import test from "node:test";

import {
  emeteraiBoxOnPage,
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

test("emeteraiBoxOnPage is a 100pt square on any page size", () => {
  const a4 = { heightPt: 842, widthPt: 595 };
  const box = emeteraiBoxOnPage(a4);
  const stamp = placementToStampBox({ ...box, page: 1 }, a4);

  assert.equal(Math.round(stamp.visURX - stamp.visLLX), 100);
  assert.equal(Math.round(stamp.visURY - stamp.visLLY), 100);
  // Lower-left below upper-right (y up).
  assert.ok(stamp.visURY > stamp.visLLY);
});

test("emeteraiBoxOnPage keeps the box on the page", () => {
  const box = emeteraiBoxOnPage(
    { heightPt: 792, widthPt: 612 },
    { x: 0.99, y: 0.99 },
  );

  assert.ok(box.x + box.width <= 1);
  assert.ok(box.y + box.height <= 1);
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
    documentTypeName: "Dokumen pelunasan utang (lebih dari 5 juta)",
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
      documentTypeName: "Surat Perjanjian",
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
      documentTypeName: "Surat Perjanjian",
      height: 0.1,
      page: 1,
      width: 0.1,
      x: 1.5,
      y: 0.1,
    }),
  );
});
