import assert from "node:assert/strict";
import { test } from "node:test";

import { createRandomId } from "./random-id.ts";

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("createRandomId uses crypto.randomUUID where there is one", () => {
  assert.match(createRandomId(), UUID_V4);
});

test("createRandomId makes a version 4 UUID without crypto.randomUUID", () => {
  // What a browser offers on plain HTTP at a network address.
  const insecure = {
    getRandomValues: crypto.getRandomValues.bind(crypto),
  } as Pick<Crypto, "getRandomValues">;
  const ids = Array.from({ length: 200 }, () => createRandomId(insecure));

  for (const id of ids) {
    assert.match(id, UUID_V4);
  }

  assert.equal(new Set(ids).size, ids.length);
});
