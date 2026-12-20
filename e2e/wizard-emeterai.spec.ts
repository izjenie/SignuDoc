import { expect, test } from "@playwright/test";

import { signInAsAdministrator } from "./support/admin-session";
import { writeSamplePdf } from "./support/sample-pdf";

// Runs after signing-flow.spec.ts, which sets up the install and its
// administrator.

test("the sender places the e-Meterai, moves it, picks its document type and takes it off", async ({
  page,
}, testInfo) => {
  await signInAsAdministrator(page);

  const pdfPath = await writeSamplePdf(testInfo.outputPath("meterai.pdf"));

  await page.goto("/envelopes/new");
  await page.getByLabel("Envelope title").fill("Perjanjian bermeterai");
  await page.getByLabel("Upload PDF").setInputFiles(pdfPath);
  await page.getByRole("button", { name: "Next ->" }).click();
  await expect(page).toHaveURL(/\/envelopes\/[^/]+\/signers$/);

  await page.getByLabel("Signer 1 name").fill("Mira Meterai");
  await page.getByLabel("Signer 1 email").fill("mira.meterai@example.com");
  await page.getByRole("button", { name: "Next →" }).click();
  await expect(page).toHaveURL(/\/prepare$/);
  await expect(
    page.getByRole("img", { name: "Rendered PDF page 1" }),
  ).toBeVisible();

  const tool = page.getByRole("button", { exact: true, name: "e-Meterai" });
  const placed = page.getByRole("button", { name: "Document · e-Meterai" });
  const settings = page.getByRole("region", { name: "e-Meterai settings" });
  const saved = page.getByRole("status").filter({ hasText: "Saved" });

  // Not placed yet: the tool offers to place it.
  await expect(tool).toContainText("Place");
  await tool.click();
  await expect(tool).toHaveAttribute("aria-pressed", "true");

  const target = page.getByLabel("Place the e-Meterai on page 1");
  const targetBox = await target.boundingBox();

  expect(targetBox).not.toBeNull();
  await target.click({
    position: { x: targetBox!.width * 0.3, y: targetBox!.height * 0.4 },
  });

  // Placed and selected, with its settings shown.
  await expect(placed).toBeVisible();
  await expect(placed).toHaveAttribute("aria-pressed", "true");
  await expect(settings).toBeVisible();
  await expect(settings.getByLabel("Document type")).toHaveValue("0");
  await expect(
    page.getByRole("button", { name: "e-Meterai, on page 1" }),
  ).toContainText("Page 1");

  // A 100pt square on a 612 x 792pt page, whatever the zoom: its sides are
  // in the same proportion to the page's as 100pt is.
  const pageBox = await page.locator("[data-field-viewport]").boundingBox();
  const placedBox = await placed.boundingBox();

  expect(pageBox).not.toBeNull();
  expect(placedBox).not.toBeNull();
  expect(placedBox!.width / pageBox!.width).toBeCloseTo(100 / 612, 2);
  expect(placedBox!.height / pageBox!.height).toBeCloseTo(100 / 792, 2);
  // It has no resize handles.
  await expect(page.getByRole("button", { name: /^Resize/ })).toHaveCount(0);

  // Another document type.
  await settings
    .getByLabel("Document type")
    .selectOption({ label: "Surat Pernyataan" });
  await expect(saved).toBeVisible();

  // Dragged to another spot.
  await page.mouse.move(
    placedBox!.x + placedBox!.width / 2,
    placedBox!.y + placedBox!.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    placedBox!.x + placedBox!.width / 2 + 120,
    placedBox!.y + placedBox!.height / 2 + 90,
    { steps: 8 },
  );
  await page.mouse.up();

  const movedBox = await placed.boundingBox();

  expect(movedBox).not.toBeNull();
  expect(movedBox!.x - placedBox!.x).toBeCloseTo(120, 0);
  expect(movedBox!.y - placedBox!.y).toBeCloseTo(90, 0);
  await expect(saved).toBeVisible();

  // The place and the type were saved: they are there after a reload.
  await page.reload();
  await expect(
    page.getByRole("img", { name: "Rendered PDF page 1" }),
  ).toBeVisible();
  await expect(placed).toBeVisible();

  const reloadedBox = await placed.boundingBox();

  expect(reloadedBox).not.toBeNull();
  expect(reloadedBox!.x).toBeCloseTo(movedBox!.x, 0);
  expect(reloadedBox!.y).toBeCloseTo(movedBox!.y, 0);
  await placed.click();
  await expect(
    settings.getByLabel("Document type").locator("option:checked"),
  ).toHaveText("Surat Pernyataan");

  // Placing it again on page 2 moves it there: a document has one.
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(placed).toHaveCount(0);
  await page.getByRole("button", { name: "e-Meterai, on page 1" }).click();
  await page.getByLabel("Place the e-Meterai on page 2").click();
  await expect(placed).toBeVisible();
  await expect(
    page.getByRole("button", { name: "e-Meterai, on page 2" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Previous page" }).click();
  await expect(placed).toHaveCount(0);
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(placed).toBeVisible();
  await expect(saved).toBeVisible();

  // Taken off, and still off after a reload.
  await placed.click();
  await settings.getByRole("button", { name: "Remove e-Meterai" }).click();
  await expect(placed).toHaveCount(0);
  await expect(tool).toContainText("Place");
  await expect(saved).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("img", { name: "Rendered PDF page 1" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(placed).toHaveCount(0);
  await expect(tool).toContainText("Place");
});

test("an administrator chooses when the e-Meterai is affixed, and the editor says so", async ({
  page,
}, testInfo) => {
  await signInAsAdministrator(page);
  await page.goto("/settings");

  const panel = page.locator("#emeterai");
  const after = panel.getByRole("radio", {
    name: /^After everyone has signed/,
  });
  const placeholder = panel.getByRole("radio", {
    name: /^A marked placeholder while signing/,
  });

  // The account in use is shown, and that it is Peruri's test service.
  await expect(panel.getByText("e2e@example.test")).toBeVisible();
  await expect(panel.getByText("Staging", { exact: true })).toBeVisible();
  await expect(after).toBeChecked();

  await placeholder.check();
  await expect(panel.getByText(/^Saved\./)).toBeVisible();
  await page.reload();
  await expect(placeholder).toBeChecked();

  // A sender placing the e-Meterai is told what will happen.
  const pdfPath = await writeSamplePdf(testInfo.outputPath("mode.pdf"));

  await page.goto("/envelopes/new");
  await page.getByLabel("Envelope title").fill("Mode e-Meterai");
  await page.getByLabel("Upload PDF").setInputFiles(pdfPath);
  await page.getByRole("button", { name: "Next ->" }).click();
  await expect(page).toHaveURL(/\/envelopes\/[^/]+\/signers$/);
  await page.getByLabel("Signer 1 name").fill("Mira Meterai");
  await page.getByLabel("Signer 1 email").fill("mira.meterai@example.com");
  await page.getByRole("button", { name: "Next →" }).click();
  await expect(page).toHaveURL(/\/prepare$/);
  await expect(
    page.getByRole("img", { name: "Rendered PDF page 1" }),
  ).toBeVisible();
  await page.getByRole("button", { exact: true, name: "e-Meterai" }).click();
  await page.getByLabel("Place the e-Meterai on page 1").click();
  await expect(
    page
      .getByRole("region", { name: "e-Meterai settings" })
      .getByText(/Signers see a marked placeholder here/),
  ).toBeVisible();

  // Back to the default, for the tests that follow.
  await page.goto("/settings");
  await after.check();
  await expect(panel.getByText(/^Saved\./)).toBeVisible();
});
