import assert from "node:assert/strict";
import test from "node:test";

import {
  emeteraiModeForEnvelope,
  EmeteraiSettingsError,
  readEmeteraiBalance,
  resolveEmeteraiMode,
  toEmeteraiSettingsView,
} from "./emeterai-settings.ts";
import type { FetchLike } from "./services/emeterai/client.ts";
import { EmeteraiError } from "./services/emeterai/errors.ts";

const ACCOUNT = {
  EMETERAI_PASSWORD: "secret",
  EMETERAI_USER: "acct@example.org",
};

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });
}

test("the administrator's choice wins over EMETERAI_MODE, which wins over the default", () => {
  assert.equal(resolveEmeteraiMode(null, {}), "after");
  assert.equal(resolveEmeteraiMode({ emeteraiMode: null }, {}), "after");
  assert.equal(
    resolveEmeteraiMode({ emeteraiMode: null }, { EMETERAI_MODE: "before" }),
    "before",
  );
  assert.equal(
    resolveEmeteraiMode(
      { emeteraiMode: "placeholder" },
      { EMETERAI_MODE: "before" },
    ),
    "placeholder",
  );
  // A mode nobody knows is not a mode.
  assert.equal(
    resolveEmeteraiMode(null, { EMETERAI_MODE: "sometimes" }),
    "after",
  );
});

test("the panel shows the account in use, and never its password", () => {
  assert.deepEqual(toEmeteraiSettingsView(null, {}), {
    account: null,
    mode: "after",
  });

  const view = toEmeteraiSettingsView(
    { emeteraiMode: "before" },
    { ...ACCOUNT, EMETERAI_ENV: "production" },
  );

  assert.deepEqual(view, {
    account: { environment: "production", user: "acct@example.org" },
    mode: "before",
  });
  assert.equal(JSON.stringify(view).includes("secret"), false);
});

test("the quota is read from Peruri with the account's token", async () => {
  const seen: Array<{ authorization: string | null; url: string }> = [];
  const fetch: FetchLike = async (input, init = {}) => {
    const url = String(input);

    seen.push({
      authorization: new Headers(init.headers).get("authorization"),
      url,
    });

    return url.includes("/api/users/login")
      ? json({
          result: { data: { login: { user: { id: "user-1" } } } },
          statusCode: "00",
          token: "jwt-token",
        })
      : json({ result: { notstamp: 2, saldo: 41 }, statusCode: "00" });
  };

  assert.deepEqual(await readEmeteraiBalance({ env: ACCOUNT, fetch }), {
    notStamped: 2,
    remaining: 41,
  });
  assert.equal(seen.length, 2);
  assert.match(seen[1]!.url, /\/function\/saldopos$/);
  assert.equal(seen[1]!.authorization, "Bearer jwt-token");
});

test("without an account there is no quota to read, and Peruri is not asked", async () => {
  let asked = false;
  const fetch: FetchLike = async () => {
    asked = true;

    return json({});
  };

  await assert.rejects(
    readEmeteraiBalance({ env: {}, fetch }),
    (error: unknown) =>
      error instanceof EmeteraiSettingsError && error.statusCode === 409,
  );
  assert.equal(asked, false);
});

test("an account Peruri refuses is reported as such", async () => {
  const fetch: FetchLike = async () =>
    json({ message: "Username/Password Anda Salah", statusCode: "25" });

  await assert.rejects(
    readEmeteraiBalance({ env: ACCOUNT, fetch }),
    (error: unknown) =>
      error instanceof EmeteraiError &&
      error.endpoint === "login" &&
      error.code === "25",
  );
});

test("a Part 11 envelope's e-Meterai goes on after signing, whatever the install's choice", () => {
  assert.equal(emeteraiModeForEnvelope("before", { part11: true }), "after");
  assert.equal(emeteraiModeForEnvelope("before", { part11: false }), "before");
  assert.equal(emeteraiModeForEnvelope("after", { part11: true }), "after");
  assert.equal(
    emeteraiModeForEnvelope("placeholder", { part11: true }),
    "placeholder",
  );
});
