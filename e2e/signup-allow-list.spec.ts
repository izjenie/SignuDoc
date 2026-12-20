import { expect, test, type Browser } from "@playwright/test";

import { E2E_PASSWORD, signInAsAdministrator } from "./support/admin-session";

// Runs after signing-flow.spec.ts, which sets up the install and its
// administrator. Part of that test is an install from before settings
// existed, so it ends with sign-up open to anyone and no list stored.

const OWN_DOMAIN_RULE = "*@example.com";
const LISTED_ADDRESS = "ivy.invited@gmail.com";
const UNLISTED_ADDRESS = "nora.notlisted@gmail.com";
const RULE_WITH_ADDRESSES =
  "Accounts can be created with an email address at @example.com, or with an address an administrator has added.";

/** Tries to sign up as a visitor who is not signed in, and returns the page. */
async function signUpAsVisitor(browser: Browser, name: string, email: string) {
  const context = await browser.newContext();
  const page = await context.newPage();

  await page.goto("/signup");
  await page.getByLabel("Full name").fill(name);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(E2E_PASSWORD);
  await page.getByRole("button", { name: "Sign up" }).click();

  return { context, page };
}

test("one address at a public mailbox can be let in, and nobody else there", async ({
  browser,
  page,
}) => {
  await signInAsAdministrator(page);
  await page.goto("/settings#organization");

  const list = page.getByLabel("Allowed domains and email addresses");
  const save = page.getByRole("button", {
    name: "Save organization settings",
  });

  await test.step("sign-up is limited to the list again", async () => {
    await expect(page.getByRole("radio", { name: /^Anyone/ })).toBeChecked();
    // The list only shows under the rule that uses it.
    await expect(list).toHaveCount(0);

    await page.getByRole("radio", { name: /^People on my list/ }).check();
    await expect(list).toHaveValue("");

    // A list with nobody on it is not a rule.
    await save.click();
    await expect(
      page.getByText(
        "Enter one or more domains or email addresses, such as *@yourcompany.com",
      ),
    ).toBeVisible();

    // A domain typed the short way is shown back as everyone at it.
    await list.fill("example.com");
    await save.click();
    await expect(page.getByText("Organization settings saved.")).toBeVisible();
    await expect(list).toHaveValue(OWN_DOMAIN_RULE);
  });

  await test.step("a public mailbox provider is refused as a whole domain", async () => {
    await list.fill(`${OWN_DOMAIN_RULE}, *@gmail.com`);
    await save.click();
    await expect(
      page.getByText(
        "Anyone can get an address at @gmail.com, so it can't be allowed as a whole domain.",
      ),
    ).toBeVisible();

    // Nothing was saved: the rule visitors are shown is the one from before.
    const context = await browser.newContext();
    const visitor = await context.newPage();

    await visitor.goto("/signup");
    await expect(
      visitor.getByText(
        "Accounts can be created with an email address at @example.com.",
      ),
    ).toBeVisible();
    await context.close();
  });

  await test.step("something that is neither a domain nor an address is pointed at", async () => {
    await list.fill(`${OWN_DOMAIN_RULE}, not-an-entry`);
    await save.click();
    await expect(
      page.getByText("Not a domain or an email address: not-an-entry"),
    ).toBeVisible();
  });

  await test.step("a single address is saved beside the domain", async () => {
    // On a line of its own and in capitals, as someone might paste it.
    await list.fill(`${OWN_DOMAIN_RULE}\nIvy.Invited@Gmail.com`);
    await save.click();
    await expect(page.getByText("Organization settings saved.")).toBeVisible();
    await expect(list).toHaveValue(`${OWN_DOMAIN_RULE}, ${LISTED_ADDRESS}`);

    await page.reload();
    await expect(list).toHaveValue(`${OWN_DOMAIN_RULE}, ${LISTED_ADDRESS}`);
  });

  await test.step("the sign-up page says there is a list, and not who is on it", async () => {
    const context = await browser.newContext();
    const visitor = await context.newPage();

    await visitor.goto("/signup");
    await expect(visitor.getByText(RULE_WITH_ADDRESSES)).toBeVisible();
    await expect(visitor.getByText("ivy.invited")).toHaveCount(0);
    await context.close();
  });

  await test.step("someone else at the same provider is turned away", async () => {
    const { context, page: visitor } = await signUpAsVisitor(
      browser,
      "Nora Notlisted",
      UNLISTED_ADDRESS,
    );

    await expect(
      visitor.getByRole("alert").filter({ hasText: RULE_WITH_ADDRESSES }),
    ).toBeVisible();
    await context.close();
  });

  await test.step("the listed address can sign up", async () => {
    const { context, page: visitor } = await signUpAsVisitor(
      browser,
      "Ivy Invited",
      LISTED_ADDRESS,
    );

    await expect(
      visitor.getByText("Check your email to verify your sender account."),
    ).toBeVisible();
    await context.close();
  });

  await test.step("taken off the list, the address is no longer on offer", async () => {
    await list.fill(OWN_DOMAIN_RULE);
    await save.click();
    await expect(page.getByText("Organization settings saved.")).toBeVisible();
    await expect(list).toHaveValue(OWN_DOMAIN_RULE);

    const context = await browser.newContext();
    const visitor = await context.newPage();

    await visitor.goto("/signup");
    await expect(
      visitor.getByText(
        "Accounts can be created with an email address at @example.com.",
      ),
    ).toBeVisible();
    await context.close();
  });

  await test.step("sign-up is opened to anyone again, as it was", async () => {
    await page.getByRole("radio", { name: /^Anyone/ }).check();
    await save.click();
    await expect(page.getByText("Organization settings saved.")).toBeVisible();
  });
});
