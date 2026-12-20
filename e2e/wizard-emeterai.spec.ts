import { expect, test } from "@playwright/test";

import { signInAsAdministrator } from "./support/admin-session";
import { extractLink, waitForEmail } from "./support/outbox";
import { readPeruriState, setPeruriQuota } from "./support/peruri";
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

const STAMPED_SIGNER_EMAIL = "sari.stempel@example.com";

test("the e-Meterai goes on once everyone has signed, and the sender tries again when the quota had run out", async ({
  browser,
  page,
}, testInfo) => {
  await signInAsAdministrator(page);

  const panel = page.locator("#emeterai");

  await test.step("the administrator checks the quota and has signers shown a placeholder", async () => {
    await setPeruriQuota(10);
    await page.goto("/settings");
    await panel.getByRole("button", { name: "Check quota" }).click();
    await expect(panel.getByText(/10 e-Meterai left/)).toBeVisible();
    await panel
      .getByRole("radio", { name: /^A marked placeholder while signing/ })
      .check();
    await expect(panel.getByText(/^Saved\./)).toBeVisible();
  });

  await test.step("the sender places a signature and the e-Meterai, and sends", async () => {
    const pdfPath = await writeSamplePdf(testInfo.outputPath("stempel.pdf"));

    await page.goto("/envelopes/new");
    await page.getByLabel("Envelope title").fill("Perjanjian Sewa Ruko");
    await page.getByLabel("Upload PDF").setInputFiles(pdfPath);
    await page.getByRole("button", { name: "Next ->" }).click();
    await expect(page).toHaveURL(/\/envelopes\/[^/]+\/signers$/);
    await page.getByLabel("Signer 1 name").fill("Sari Stempel");
    await page.getByLabel("Signer 1 email").fill(STAMPED_SIGNER_EMAIL);
    await page.getByRole("button", { name: "Next →" }).click();
    await expect(page).toHaveURL(/\/prepare$/);

    const signatureTarget = page.getByLabel("Place Signature on page 1");

    await page.getByRole("button", { exact: true, name: "Signature" }).click();

    const box = await signatureTarget.boundingBox();

    await signatureTarget.click({
      position: { x: box!.width * 0.3, y: box!.height * 0.7 },
    });
    await page.getByRole("button", { exact: true, name: "e-Meterai" }).click();
    await page.getByLabel("Place the e-Meterai on page 1").click({
      position: { x: box!.width * 0.6, y: box!.height * 0.3 },
    });
    await expect(
      page.getByRole("button", { name: "Document · e-Meterai" }),
    ).toBeVisible();
    await expect(
      page.getByRole("status").filter({ hasText: "Saved" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Next →" }).click();
    await expect(page).toHaveURL(/\/review$/);
    await page.getByRole("button", { name: "Send envelope" }).click();

    const confirmation = page.getByRole("dialog", {
      name: "Send this envelope?",
    });

    await confirmation.getByRole("checkbox").check();
    await confirmation.getByRole("button", { name: "Send now" }).click();
    await expect(page).toHaveURL(/\/envelopes\/[^/]+$/);
    await expect(page.getByTestId("emeterai-status")).toContainText(
      "goes on page 1 once everyone has signed",
    );
  });

  await test.step("the signer sees where it will go, and signs while the quota is used up", async () => {
    await setPeruriQuota(0);

    const invitation = await waitForEmail({
      template: "signing_invitation",
      to: STAMPED_SIGNER_EMAIL,
    });
    const signerContext = await browser.newContext({
      viewport: { height: 900, width: 1440 },
    });
    const signerPage = await signerContext.newPage();

    await signerPage.goto(extractLink(invitation.text, "/sign/"));

    const consent = signerPage.getByRole("dialog", { name: "Before you sign" });

    await consent
      .getByRole("checkbox", {
        name: "I agree to use electronic records and signatures",
      })
      .check();
    await consent.getByRole("button", { name: "Agree and continue" }).click();
    await expect(consent).toBeHidden();

    // A marked box, in words: nothing that looks like an e-Meterai.
    const placeholder = signerPage.getByTestId("emeterai-placeholder");

    await expect(placeholder).toBeVisible();
    await expect(placeholder).toContainText("e-Meterai goes here");
    await expect(placeholder).toContainText("after everyone has signed");

    await signerPage
      .getByRole("button", { exact: true, name: "Signature" })
      .click();
    await signerPage
      .getByRole("dialog", { name: "Add your signature" })
      .getByRole("button", { name: "Apply signature" })
      .click();
    await signerPage.getByRole("button", { name: "Finish" }).click();
    await signerPage
      .getByRole("dialog", { name: "Finish signing?" })
      .getByRole("button", { name: "Finish signing" })
      .click();
    // The signer is done, whatever Peruri answered.
    await expect(signerPage).toHaveURL(/\/sign\/[^/]+\/done/);
    await signerContext.close();
  });

  await test.step("the sender is told why it is not on, tops up, and tries again", async () => {
    const status = page.getByTestId("emeterai-status");

    await page.reload();
    await expect(status).toContainText(
      "The e-Meterai is not on this document yet",
    );
    // Nothing was taken from the quota for it.
    expect((await readPeruriState()).serialNumbers).toHaveLength(0);

    await setPeruriQuota(3);
    await status.getByRole("button", { name: "Try again" }).click();
    await expect(status).toContainText("e-Meterai affixed");
    await expect(status).toContainText(/STANDIN\d{6}/);
    await expect(
      page.getByText(/e-Meterai affixed, serial number STANDIN\d{6}/),
    ).toBeVisible();
    expect((await readPeruriState()).quota).toBe(2);

    // Held back until now: the finished document, sent to the signer.
    const completion = await waitForEmail({
      template: "completion_notification",
      to: STAMPED_SIGNER_EMAIL,
    });

    expect(
      completion.attachments?.some((attachment) =>
        attachment.filename.endsWith("signed.pdf"),
      ),
    ).toBe(true);
  });

  // Back to the default, for the tests that follow.
  await page.goto("/settings");
  await panel
    .getByRole("radio", { name: /^After everyone has signed/ })
    .check();
  await expect(panel.getByText(/^Saved\./)).toBeVisible();
});

const BEFORE_SIGNER_EMAIL = "bima.sebelum@example.com";

test("with the e-Meterai affixed before signing, sending uses one and the signer signs the stamped document", async ({
  browser,
  page,
}, testInfo) => {
  await signInAsAdministrator(page);

  const panel = page.locator("#emeterai");
  const status = page.getByTestId("emeterai-status");

  await page.goto("/settings");
  await panel.getByRole("radio", { name: /^Before anyone signs/ }).check();
  await expect(panel.getByText(/^Saved\./)).toBeVisible();

  await test.step("without quota the envelope is not sent, and the sender is told why", async () => {
    const pdfPath = await writeSamplePdf(testInfo.outputPath("sebelum.pdf"));

    await setPeruriQuota(0);
    await page.goto("/envelopes/new");
    await page.getByLabel("Envelope title").fill("Perjanjian Kerja Sama");
    await page.getByLabel("Upload PDF").setInputFiles(pdfPath);
    await page.getByRole("button", { name: "Next ->" }).click();
    await expect(page).toHaveURL(/\/envelopes\/[^/]+\/signers$/);
    await page.getByLabel("Signer 1 name").fill("Bima Sebelum");
    await page.getByLabel("Signer 1 email").fill(BEFORE_SIGNER_EMAIL);
    await page.getByRole("button", { name: "Next →" }).click();
    await expect(page).toHaveURL(/\/prepare$/);

    const signatureTarget = page.getByLabel("Place Signature on page 1");

    await page.getByRole("button", { exact: true, name: "Signature" }).click();

    const box = await signatureTarget.boundingBox();

    await signatureTarget.click({
      position: { x: box!.width * 0.3, y: box!.height * 0.7 },
    });
    await page.getByRole("button", { exact: true, name: "e-Meterai" }).click();
    await page.getByLabel("Place the e-Meterai on page 1").click({
      position: { x: box!.width * 0.6, y: box!.height * 0.3 },
    });
    // The sender is told it goes on at once.
    await expect(
      page
        .getByRole("region", { name: "e-Meterai settings" })
        .getByText(/affixed when you send the envelope/),
    ).toBeVisible();
    await expect(
      page.getByRole("status").filter({ hasText: "Saved" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Next →" }).click();
    await expect(page).toHaveURL(/\/review$/);
    await page.getByRole("button", { name: "Send envelope" }).click();

    const confirmation = page.getByRole("dialog", {
      name: "Send this envelope?",
    });

    await confirmation.getByRole("checkbox").check();
    await confirmation.getByRole("button", { name: "Send now" }).click();
    await expect(
      confirmation.getByText(/its e-Meterai could not be affixed/),
    ).toBeVisible();
    await expect(page).toHaveURL(/\/review$/);
    expect((await readPeruriState()).quota).toBe(0);
  });

  await test.step("with quota it is sent with its e-Meterai on", async () => {
    await setPeruriQuota(4);

    const confirmation = page.getByRole("dialog", {
      name: "Send this envelope?",
    });

    await confirmation.getByRole("button", { name: "Send now" }).click();
    await expect(page).toHaveURL(/\/envelopes\/[^/]+$/);
    await expect(status).toContainText("e-Meterai affixed");
    await expect(status).toContainText(/STANDIN\d{6}/);
    await expect(
      page.getByText(
        /e-Meterai affixed before signing, serial number STANDIN\d{6}/,
      ),
    ).toBeVisible();
    expect((await readPeruriState()).quota).toBe(3);
  });

  await test.step("the signer signs, and no second e-Meterai is used", async () => {
    const invitation = await waitForEmail({
      template: "signing_invitation",
      to: BEFORE_SIGNER_EMAIL,
    });
    const signerContext = await browser.newContext({
      viewport: { height: 900, width: 1440 },
    });
    const signerPage = await signerContext.newPage();

    await signerPage.goto(extractLink(invitation.text, "/sign/"));

    const consent = signerPage.getByRole("dialog", { name: "Before you sign" });

    await consent
      .getByRole("checkbox", {
        name: "I agree to use electronic records and signatures",
      })
      .check();
    await consent.getByRole("button", { name: "Agree and continue" }).click();
    await expect(consent).toBeHidden();
    // The real one is on the document already: no placeholder.
    await expect(signerPage.getByTestId("emeterai-placeholder")).toHaveCount(0);
    await signerPage
      .getByRole("button", { exact: true, name: "Signature" })
      .click();
    await signerPage
      .getByRole("dialog", { name: "Add your signature" })
      .getByRole("button", { name: "Apply signature" })
      .click();
    await signerPage.getByRole("button", { name: "Finish" }).click();
    await signerPage
      .getByRole("dialog", { name: "Finish signing?" })
      .getByRole("button", { name: "Finish signing" })
      .click();
    await expect(signerPage).toHaveURL(/\/sign\/[^/]+\/done/);
    await signerContext.close();

    const completion = await waitForEmail({
      template: "completion_notification",
      to: BEFORE_SIGNER_EMAIL,
    });

    expect(
      completion.attachments?.some((attachment) =>
        attachment.filename.endsWith("signed.pdf"),
      ),
    ).toBe(true);
    expect((await readPeruriState()).quota).toBe(3);
    await page.reload();
    await expect(status).toContainText("e-Meterai affixed");
  });

  // Back to the default, for the tests that follow.
  await page.goto("/settings");
  await panel
    .getByRole("radio", { name: /^After everyone has signed/ })
    .check();
  await expect(panel.getByText(/^Saved\./)).toBeVisible();
});
