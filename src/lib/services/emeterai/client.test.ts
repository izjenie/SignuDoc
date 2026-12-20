import assert from "node:assert/strict";
import test from "node:test";

import { createEmeteraiClient, type FetchLike } from "./client.ts";
import type { EmeteraiConfig } from "./config.ts";
import { EmeteraiError } from "./errors.ts";
import { stampDocument } from "./index.ts";

const CONFIG: EmeteraiConfig = {
  baseUrls: {
    backend: "https://backend.test",
    fileUpload: "https://upload.test",
    stamp: "https://stamp.test",
    stampV2: "https://stampv2.test",
  },
  docPassword: "",
  environment: "staging",
  mode: "after",
  password: "secret",
  user: "acct@example.org",
};

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  });
}

/** A fetch that routes by URL substring and records every call. */
function routedFetch(routes: Array<{ on: string; handle: Handler }>): {
  calls: Array<{ init: RequestInit; url: string }>;
  fetch: FetchLike;
} {
  const calls: Array<{ init: RequestInit; url: string }> = [];
  const fetch: FetchLike = async (input, init = {}) => {
    const url = String(input);
    calls.push({ init, url });
    const route = routes.find((candidate) => url.includes(candidate.on));

    if (!route) {
      throw new Error(`No route for ${url}`);
    }

    return route.handle(url, init);
  };

  return { calls, fetch };
}

const LOGIN_OK = {
  message: "success",
  result: { data: { login: { user: { id: "user-1" } } } },
  statusCode: "00",
  token: "jwt-token",
};

test("login returns the token and user id", async () => {
  const { fetch } = routedFetch([
    { handle: () => json(LOGIN_OK), on: "/api/users/login" },
  ]);
  const client = createEmeteraiClient(CONFIG, { fetch });

  const result = await client.login();

  assert.deepEqual(result, { token: "jwt-token", userId: "user-1" });
});

test("login maps a wrong-credentials code to an EmeteraiError", async () => {
  const { fetch } = routedFetch([
    {
      handle: () =>
        json(
          {
            message: "error",
            result: "Username/Password Anda Salah",
            statusCode: "25",
          },
          400,
        ),
      on: "/api/users/login",
    },
  ]);
  const client = createEmeteraiClient(CONFIG, { fetch });

  await assert.rejects(client.login(), (error) => {
    assert.ok(error instanceof EmeteraiError);
    assert.equal(error.endpoint, "login");
    assert.equal(error.code, "25");
    return true;
  });
});

test("uploadDoc sends the token as a form field and returns the file id", async () => {
  let sawToken: FormDataEntryValue | null = null;
  const { fetch } = routedFetch([
    {
      handle: (_url, init) => {
        assert.ok(init.body instanceof FormData);
        sawToken = init.body.get("token");
        assert.ok(init.body.get("file") instanceof Blob);
        return json({ id: "file-9", name: "doc.pdf" });
      },
      on: "/uploaddoc2",
    },
  ]);
  const client = createEmeteraiClient(CONFIG, { fetch });

  const result = await client.uploadDoc("jwt-token", {
    bytes: new Uint8Array([1, 2, 3]),
    filename: "doc.pdf",
  });

  assert.equal(sawToken, "jwt-token");
  assert.deepEqual(result, { idFile: "file-9", name: "doc.pdf" });
});

test("uploadDoc rejects a refused token", async () => {
  const { fetch } = routedFetch([
    {
      handle: () =>
        json({
          message: "error",
          result: "Token Expired or Failed",
          statusCode: "01",
        }),
      on: "/uploaddoc2",
    },
  ]);
  const client = createEmeteraiClient(CONFIG, { fetch });

  await assert.rejects(
    client.uploadDoc("jwt-token", {
      bytes: new Uint8Array([1]),
      filename: "doc.pdf",
    }),
    (error) => {
      assert.ok(error instanceof EmeteraiError);
      assert.equal(error.code, "01");
      assert.equal(error.serverMessage, "Token Expired or Failed");
      return true;
    },
  );
});

test("generateSerialNumber returns the serial and QR file name", async () => {
  const { fetch } = routedFetch([
    {
      handle: () =>
        json({
          result: { filenameQR: "qr_abc.png", sn: "SN12345" },
          statusCode: "00",
        }),
      on: "/chanel/stampv2",
    },
  ]);
  const client = createEmeteraiClient(CONFIG, { fetch });

  const result = await client.generateSerialNumber("jwt-token", {
    documentDate: "2026-12-20",
    documentNumber: "1",
    documentType: "4b",
    documentValue: "10000",
    idFile: "file-9",
    name: "doc.pdf",
  });

  assert.deepEqual(result, {
    qrFilename: "qr_abc.png",
    serialNumber: "SN12345",
  });
});

test("generateSerialNumber flags an out-of-quota failure", async () => {
  const { fetch } = routedFetch([
    {
      handle: () =>
        json({
          message: "error",
          result: { err: "Saldo Tidak Cukup/ Tidak ditemukan" },
          statusCode: "93",
        }),
      on: "/chanel/stampv2",
    },
  ]);
  const client = createEmeteraiClient(CONFIG, { fetch });

  await assert.rejects(
    client.generateSerialNumber("jwt-token", {
      documentDate: "2026-12-20",
      documentNumber: "1",
      documentType: "4b",
      documentValue: "10000",
      idFile: "file-9",
      name: "doc.pdf",
    }),
    (error) => {
      assert.ok(error instanceof EmeteraiError);
      assert.equal(error.isQuotaExhausted, true);
      return true;
    },
  );
});

test("stamp returns the download url and sends the serial as refToken", async () => {
  let body: Record<string, unknown> = {};
  const { fetch } = routedFetch([
    {
      handle: (_url, init) => {
        body = JSON.parse(String(init.body));
        return json({
          statusCode: "00",
          urlFile: "https://upload.test/getfile3/final_file-9.pdf",
        });
      },
      on: "/keystamp/adapter/docSigningZ",
    },
  ]);
  const client = createEmeteraiClient(CONFIG, { fetch });

  const result = await client.stamp("jwt-token", {
    box: { page: 1, visLLX: 10, visLLY: 110, visURX: 110, visURY: 10 },
    destPath: "/sharefolder/final_file-9.pdf",
    idFile: "file-9",
    qrPath: "/sharefolder/qr_abc.png",
    reason: "Akta",
    serialNumber: "SN12345",
    srcPath: "/sharefolder/file-9.pdf",
  });

  assert.equal(result.urlFile, "https://upload.test/getfile3/final_file-9.pdf");
  assert.equal(body.refToken, "SN12345");
  assert.equal(body.onPrem, false);
  assert.equal(body.visSignaturePage, 1);
});

test("downloadStamped returns the pdf bytes", async () => {
  const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
  const { fetch } = routedFetch([
    { handle: () => new Response(pdf, { status: 200 }), on: "/getfile3/" },
  ]);
  const client = createEmeteraiClient(CONFIG, { fetch });

  const bytes = await client.downloadStamped(
    "https://upload.test/getfile3/final_file-9.pdf",
  );

  assert.deepEqual(bytes, pdf);
});

test("checkSaldo reads the balance", async () => {
  const { fetch } = routedFetch([
    {
      handle: () =>
        json({
          result: { message: "success", notstamp: 2, saldo: 5, status: "00" },
        }),
      on: "/function/saldopos",
    },
  ]);
  const client = createEmeteraiClient(CONFIG, { fetch });

  assert.deepEqual(await client.checkSaldo("jwt-token"), {
    notStamp: 2,
    saldo: 5,
  });
});

test("stampDocument runs login, upload, serial, stamp and download in order", async () => {
  const seen: string[] = [];
  const pdfOut = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
  const { fetch } = routedFetch([
    {
      handle: () => {
        seen.push("login");
        return json(LOGIN_OK);
      },
      on: "/api/users/login",
    },
    {
      handle: () => {
        seen.push("upload");
        return json({ id: "file-9", name: "doc.pdf" });
      },
      on: "/uploaddoc2",
    },
    {
      handle: () => {
        seen.push("serial");
        return json({
          result: { filenameQR: "qr_abc.png", sn: "SN12345" },
          statusCode: "00",
        });
      },
      on: "/chanel/stampv2",
    },
    {
      handle: () => {
        seen.push("stamp");
        return json({
          statusCode: "00",
          urlFile: "https://upload.test/getfile3/final_file-9.pdf",
        });
      },
      on: "/keystamp/adapter/docSigningZ",
    },
    {
      handle: () => {
        seen.push("download");
        return new Response(pdfOut, { status: 200 });
      },
      on: "/getfile3/",
    },
  ]);
  const client = createEmeteraiClient(CONFIG, { fetch });

  const result = await stampDocument(client, {
    box: { page: 1, visLLX: 10, visLLY: 110, visURX: 110, visURY: 10 },
    documentDate: "2026-12-20",
    documentNumber: "1",
    documentType: "4b",
    documentValue: "10000",
    filename: "doc.pdf",
    pdf: new Uint8Array([1, 2, 3]),
  });

  assert.deepEqual(seen, ["login", "upload", "serial", "stamp", "download"]);
  assert.equal(result.serialNumber, "SN12345");
  assert.deepEqual(result.stampedPdf, pdfOut);
});
