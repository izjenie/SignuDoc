import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";

import { PDFDocument, PDFString, rgb, StandardFonts } from "pdf-lib";

import { appendRevision } from "../pdf-revision.ts";
import type { EmeteraiBaseUrls } from "./config.ts";

// A stand-in for Peruri's On-Cloud e-Meterai service, for tests. It keeps to
// the calls the client makes: sign in, upload, make a serial number (which
// uses one e-Meterai from the quota), stamp, download, and the quota.
//
// It is NOT an e-Meterai: what it puts on the document says "stand-in" and
// carries no Peruri certificate.

export const PERURI_STAND_IN_ACCOUNT = {
  password: "stand-in-password",
  user: "stand-in@example.test",
};

const TOKEN = "stand-in-token";

type Step = "download" | "login" | "serial" | "stamp" | "upload";

export type PeruriStandIn = {
  baseUrls: EmeteraiBaseUrls;
  close: () => Promise<void>;
  /** EMETERAI_* settings that point the app at this stand-in. */
  env: Record<string, string>;
  state: {
    /** The steps asked for, in order. */
    calls: Step[];
    /**
     * How many times each step should fail from now on, counted down as it
     * does. Peruri's error code 97 for stamp, an HTTP 500 for the others.
     */
    failures: Partial<Record<Step, number>>;
    /** e-Meterai left in the account. Making a serial number takes one. */
    quota: number;
    /**
     * When true, the stamped document is saved again whole, in a form
     * nothing can be added to after it (a cross-reference stream).
     */
    rewritesDocument: boolean;
    /** The serial numbers made, in order. */
    serialNumbers: string[];
    /** The stamp calls received, as sent. */
    stampRequests: Array<Record<string, unknown>>;
  };
  url: string;
};

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];

  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }

  return Buffer.concat(chunks);
}

function json(response: ServerResponse, status: number, body: unknown) {
  response
    .writeHead(status, { "content-type": "application/json" })
    .end(JSON.stringify(body));
}

function parseJson(body: Buffer): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8") || "{}");

    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function numberOf(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * The document with a marked box where the stamp call asked for it, holding
 * the serial number. Added as an incremental update when the file allows
 * it, as a signing service does, so what was there before is untouched.
 */
async function markDocument(
  source: Uint8Array,
  stamp: Record<string, unknown>,
  serialNumber: string,
  rewrite: boolean,
): Promise<Uint8Array> {
  const pageIndex = Math.max(0, numberOf(stamp.visSignaturePage, 1) - 1);
  const left = Math.min(numberOf(stamp.visLLX, 0), numberOf(stamp.visURX, 0));
  const right = Math.max(numberOf(stamp.visLLX, 0), numberOf(stamp.visURX, 0));
  const bottom = Math.min(numberOf(stamp.visLLY, 0), numberOf(stamp.visURY, 0));
  const top = Math.max(numberOf(stamp.visLLY, 0), numberOf(stamp.visURY, 0));
  const label = `e-Meterai stand-in ${serialNumber}`;

  async function draw(document: PDFDocument) {
    const page = document.getPage(
      Math.min(pageIndex, document.getPageCount() - 1),
    );
    const font = await document.embedFont(StandardFonts.Helvetica);
    const scratch = document.addPage([page.getWidth(), page.getHeight()]);

    scratch.drawRectangle({
      borderColor: rgb(0.54, 0.33, 0),
      borderWidth: 1,
      color: rgb(0.99, 0.95, 0.85),
      height: top - bottom,
      width: right - left,
      x: left,
      y: bottom,
    });
    scratch.drawText("STAND-IN", {
      color: rgb(0.54, 0.33, 0),
      font,
      size: 9,
      x: left + 6,
      y: bottom + (top - bottom) / 2,
    });
    scratch.drawText(serialNumber, {
      color: rgb(0.54, 0.33, 0),
      font,
      size: 6,
      x: left + 6,
      y: bottom + (top - bottom) / 2 - 10,
    });

    const appearance = await document.embedPage(scratch, {
      bottom,
      left,
      right,
      top,
    });

    document.removePage(document.getPageCount() - 1);
    page.node.addAnnot(
      document.context.register(
        document.context.obj({
          AP: { N: appearance.ref },
          Contents: PDFString.of(label),
          F: 4 | 64 | 128,
          NM: PDFString.of(`emeterai-stand-in-${serialNumber}`),
          Rect: [left, bottom, right, top],
          Subtype: "Stamp",
          Type: "Annot",
        }),
      ),
    );
  }

  if (!rewrite) {
    try {
      const revision = await appendRevision(source, {
        edit: ({ document }) => draw(document),
      });

      return revision.bytes;
    } catch {
      // A file an update cannot be added to (a cross-reference stream, say).
    }
  }

  const document = await PDFDocument.load(source, { updateMetadata: false });

  await draw(document);

  return document.save({ useObjectStreams: rewrite });
}

export async function startPeruriStandIn({
  account = PERURI_STAND_IN_ACCOUNT,
  port = 0,
  quota = 10,
}: {
  /** The one account that can sign in. */
  account?: { password: string; user: string };
  port?: number;
  quota?: number;
} = {}): Promise<PeruriStandIn> {
  const state: PeruriStandIn["state"] = {
    calls: [],
    failures: {},
    quota,
    rewritesDocument: false,
    serialNumbers: [],
    stampRequests: [],
  };
  const uploads = new Map<string, { bytes: Uint8Array; name: string }>();
  const serialForFile = new Map<string, string>();
  const stamped = new Map<string, Uint8Array>();
  let counter = 0;
  let base = "";

  function shouldFail(step: Step): boolean {
    const left = state.failures[step] ?? 0;

    if (left <= 0) {
      return false;
    }

    state.failures[step] = left - 1;

    return true;
  }

  function hasBearer(request: IncomingMessage): boolean {
    return request.headers.authorization === `Bearer ${TOKEN}`;
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", base);
    const path = url.pathname;

    if (path === "/health") {
      json(response, 200, { ok: true });
      return;
    }

    // For the end-to-end test, which runs the stand-in as its own process.
    if (path === "/control" && request.method === "POST") {
      const body = parseJson(await readBody(request));

      if (typeof body.quota === "number") {
        state.quota = body.quota;
      }

      if (body.failures && typeof body.failures === "object") {
        state.failures = body.failures as PeruriStandIn["state"]["failures"];
      }

      json(response, 200, { state });
      return;
    }

    if (path === "/control" && request.method === "GET") {
      json(response, 200, { state });
      return;
    }

    if (path === "/backend/api/users/login" && request.method === "POST") {
      state.calls.push("login");

      if (shouldFail("login")) {
        response.writeHead(500).end("stand-in failure");
        return;
      }

      const body = parseJson(await readBody(request));

      if (body.user !== account.user || body.password !== account.password) {
        json(response, 200, {
          message: "Username/Password Anda Salah",
          statusCode: "25",
        });
        return;
      }

      json(response, 200, {
        message: "success",
        result: { data: { login: { user: { id: "stand-in-user" } } } },
        statusCode: "00",
        token: TOKEN,
      });
      return;
    }

    if (path === "/backend/function/saldopos" && request.method === "POST") {
      if (!hasBearer(request)) {
        json(response, 200, { message: "Token Failed", statusCode: "01" });
        return;
      }

      json(response, 200, {
        result: {
          notstamp: [...serialForFile.keys()].filter(
            (idFile) => !stamped.has(idFile),
          ).length,
          saldo: state.quota,
        },
        statusCode: "00",
      });
      return;
    }

    if (path === "/fileupload/uploaddoc2" && request.method === "POST") {
      state.calls.push("upload");

      if (shouldFail("upload")) {
        response.writeHead(500).end("stand-in failure");
        return;
      }

      const form = await new Request(url, {
        body: new Uint8Array(await readBody(request)),
        headers: { "content-type": request.headers["content-type"] ?? "" },
        method: "POST",
      }).formData();
      const file = form.get("file");

      // Peruri's upload host needs the token as a Bearer header and as a
      // form field. Without the header it fails outright.
      if (!hasBearer(request)) {
        json(response, 500, {
          message:
            "Internal Server errorCannot read properties of undefined (reading 'split')",
          statusCode: "99",
        });
        return;
      }

      if (form.get("token") !== TOKEN || !(file instanceof File)) {
        json(response, 200, {
          message: "Token Expired or Failed",
          statusCode: "01",
        });
        return;
      }

      counter += 1;

      const idFile = `standin-file-${String(counter)}`;

      uploads.set(idFile, {
        bytes: new Uint8Array(await file.arrayBuffer()),
        name: file.name,
      });
      json(response, 200, { id: idFile, name: file.name });
      return;
    }

    if (path === "/stampv2/jenisdoc" && request.method === "GET") {
      json(response, 200, {
        result: [
          { kode: "3", nama: "Surat Perjanjian" },
          { kode: "2", nama: "Dokumen lain-lain" },
        ],
        statusCode: "00",
      });
      return;
    }

    if (path === "/stampv2/chanel/stampv2" && request.method === "POST") {
      state.calls.push("serial");

      if (shouldFail("serial")) {
        response.writeHead(500).end("stand-in failure");
        return;
      }

      const body = parseJson(await readBody(request));
      const idFile = typeof body.idfile === "string" ? body.idfile : "";

      if (!hasBearer(request)) {
        json(response, 200, { message: "Token Failed", statusCode: "01" });
        return;
      }

      if (!uploads.has(idFile) || typeof body.namadoc !== "string") {
        json(response, 200, {
          result: { err: "Field mandatory tidak lengkap" },
          statusCode: "90",
        });
        return;
      }

      if (state.quota <= 0) {
        json(response, 200, {
          result: { err: "Saldo Tidak Cukup/ Tidak ditemukan" },
          statusCode: "93",
        });
        return;
      }

      state.quota -= 1;

      const serialNumber = `STANDIN${String(state.serialNumbers.length + 1).padStart(6, "0")}`;

      state.serialNumbers.push(serialNumber);
      serialForFile.set(idFile, serialNumber);
      json(response, 200, {
        result: { filenameQR: `${serialNumber}.png`, sn: serialNumber },
        statusCode: "00",
      });
      return;
    }

    if (
      path === "/stamp/keystamp/adapter/docSigningZ" &&
      request.method === "POST"
    ) {
      state.calls.push("stamp");

      const body = parseJson(await readBody(request));

      state.stampRequests.push(body);

      // The stamp host answers with errorCode/errorMessage, not statusCode.
      if (shouldFail("stamp")) {
        json(response, 200, {
          errorCode: "97",
          errorMessage: "Internal Server Error",
          status: "False",
        });
        return;
      }

      const idFile = typeof body.docId === "string" ? body.docId : "";
      const upload = uploads.get(idFile);

      if (body.src !== `/sharefolder/doc_${idFile}.pdf`) {
        json(response, 200, {
          errorCode: "81",
          errorMessage: `source file /app${String(body.src)} not found`,
          status: "False",
        });
        return;
      }

      if (
        body.jwToken !== TOKEN ||
        !upload ||
        serialForFile.get(idFile) !== body.refToken
      ) {
        json(response, 200, {
          errorCode: "07",
          errorMessage: "Serial number tidak valid",
          status: "False",
        });
        return;
      }

      stamped.set(
        idFile,
        await markDocument(
          upload.bytes,
          body,
          String(body.refToken),
          state.rewritesDocument,
        ),
      );
      // Peruri also sends a urlFile, which refuses every token; the stamped
      // file is served from /getfile3/<id> instead.
      json(response, 200, {
        errorCode: "00",
        errorMessage: "-",
        status: "True",
        urlFile: `${base}/fileupload/getfile3/final_${idFile}.pdf`,
      });
      return;
    }

    const download = /^\/fileupload\/getfile3\/([^/]+)$/.exec(path);

    if (download && request.method === "GET") {
      state.calls.push("download");

      if (shouldFail("download")) {
        response.writeHead(500).end();
        return;
      }

      if (!hasBearer(request)) {
        json(response, 200, {
          message: "error",
          result: "Token Expired or Failed",
          statusCode: "01",
        });
        return;
      }

      const bytes = stamped.get(decodeURIComponent(download[1] ?? ""));

      if (!bytes) {
        json(response, 400, {
          message: "file not found",
          status: "failed",
          statusCode: "02",
        });
        return;
      }

      response
        .writeHead(200, { "content-type": "application/pdf" })
        .end(Buffer.from(bytes));
      return;
    }

    response.writeHead(404).end();
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) {
        response.writeHead(500);
      }

      response.end();
    });
  });

  await new Promise<void>((resolve) =>
    server.listen(port, "127.0.0.1", resolve),
  );

  const address = server.address();

  base = `http://127.0.0.1:${String(typeof address === "object" && address ? address.port : 0)}`;

  const baseUrls: EmeteraiBaseUrls = {
    backend: `${base}/backend`,
    fileUpload: `${base}/fileupload`,
    stamp: `${base}/stamp`,
    stampV2: `${base}/stampv2`,
  };

  return {
    baseUrls,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
    env: {
      EMETERAI_BASE_BACKEND: baseUrls.backend,
      EMETERAI_BASE_FILEUPLOAD: baseUrls.fileUpload,
      EMETERAI_BASE_STAMP: baseUrls.stamp,
      EMETERAI_BASE_STAMPV2: baseUrls.stampV2,
      EMETERAI_PASSWORD: account.password,
      EMETERAI_USER: account.user,
    },
    state,
    url: base,
  };
}
