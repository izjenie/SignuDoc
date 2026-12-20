import assert from "node:assert/strict";
import test from "node:test";

import { isEmeteraiEnabled, readEmeteraiConfig } from "./config.ts";

test("readEmeteraiConfig returns null without credentials", () => {
  assert.equal(readEmeteraiConfig({}), null);
  assert.equal(readEmeteraiConfig({ EMETERAI_USER: "u" }), null);
  assert.equal(isEmeteraiEnabled({ EMETERAI_PASSWORD: "p" }), false);
});

test("readEmeteraiConfig defaults to staging base URLs", () => {
  const config = readEmeteraiConfig({
    EMETERAI_PASSWORD: "p",
    EMETERAI_USER: "u",
  });

  assert.ok(config);
  assert.equal(config.environment, "staging");
  assert.equal(
    config.baseUrls.backend,
    "https://backendservicestg.e-meterai.co.id",
  );
  assert.equal(
    config.baseUrls.fileUpload,
    "https://fileuploadstg.e-meterai.co.id",
  );
  assert.equal(
    config.baseUrls.stamp,
    "https://stampservicestg.e-meterai.co.id",
  );
  assert.equal(config.baseUrls.stampV2, "https://stampv2stg.e-meterai.co.id");
  // Default mode and docpass.
  assert.equal(config.mode, "after");
  assert.equal(config.docPassword, "");
});

test("readEmeteraiConfig uses production base URLs when asked", () => {
  const config = readEmeteraiConfig({
    EMETERAI_ENV: "production",
    EMETERAI_PASSWORD: "p",
    EMETERAI_USER: "u",
  });

  assert.ok(config);
  assert.equal(config.environment, "production");
  assert.equal(
    config.baseUrls.backend,
    "https://backendservice.e-meterai.co.id",
  );
  assert.equal(
    config.baseUrls.fileUpload,
    "https://fileupload.e-meterai.co.id",
  );
  assert.equal(config.baseUrls.stamp, "https://stampservice.e-meterai.co.id");
});

test("readEmeteraiConfig lets each host be overridden and trims slashes", () => {
  const config = readEmeteraiConfig({
    EMETERAI_BASE_STAMP: "https://stamp.proxy.local/",
    EMETERAI_PASSWORD: "p",
    EMETERAI_USER: "u",
  });

  assert.ok(config);
  assert.equal(config.baseUrls.stamp, "https://stamp.proxy.local");
  // Other hosts keep their staging defaults.
  assert.equal(config.baseUrls.stampV2, "https://stampv2stg.e-meterai.co.id");
});

test("readEmeteraiConfig parses a valid mode and falls back otherwise", () => {
  const before = readEmeteraiConfig({
    EMETERAI_MODE: "before",
    EMETERAI_PASSWORD: "p",
    EMETERAI_USER: "u",
  });
  const bogus = readEmeteraiConfig({
    EMETERAI_MODE: "whenever",
    EMETERAI_PASSWORD: "p",
    EMETERAI_USER: "u",
  });

  assert.equal(before?.mode, "before");
  assert.equal(bogus?.mode, "after");
});
