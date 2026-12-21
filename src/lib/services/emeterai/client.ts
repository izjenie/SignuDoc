import type { EmeteraiConfig } from "./config.ts";
import {
  EmeteraiError,
  EmeteraiTransportError,
  type EmeteraiEndpoint,
} from "./errors.ts";

// Thin, faithful wrappers over Peruri's On-Cloud HTTP API. Each verified call
// is one method; the request shapes match the On-Cloud Postman collection
// ("EMETERAI - ON CLOUD HARDCODE") and the On-Cloud web-service document.
//
// Auth: the login token (24h JWT) goes as `Authorization: Bearer <token>` to
// the backend and stampV2 hosts. The file-upload host needs it twice: as a
// Bearer header and as a multipart form field named `token`. Without the
// header it fails with a 500 ("reading 'split'"); with the header but no
// field it refuses with code 01 "Token Expired or Failed". Checked against
// staging on 21 December 2026. The stamp host reads the token from the body
// as `jwToken`.

export type FetchLike = typeof fetch;

const DEFAULT_TIMEOUT_MS = 30_000;

export type EmeteraiLogin = {
  token: string;
  userId: string;
};

export type UploadedDocument = {
  /** Peruri's id for the uploaded file (used as docId / to build paths). */
  idFile: string;
  /** The stored file name Peruri reports back. */
  name: string;
};

export type GeneratedSerialNumber = {
  /** File name of the QR image Peruri generated, under its share folder. */
  qrFilename: string;
  serialNumber: string;
};

export type DocumentType = {
  /** Tax code, e.g. "2", "3", "4a", "4b". Passed as `namadoc`. */
  kode: string;
  nama: string;
};

export type Saldo = {
  /** Serial numbers generated but not yet stamped. */
  notStamp: number;
  /** Purchased quota still available. */
  saldo: number;
};

export type GenerateSerialNumberInput = {
  /** Tax code of the document type (`namadoc`), from listDocumentTypes. */
  documentType: string;
  /** `nodoc`: the document's own number/reference. */
  documentNumber: string;
  /** `tgldoc`: the document date, "YYYY-MM-DD". */
  documentDate: string;
  /** `nilaidoc`: the stamp-duty value, e.g. "10000". */
  documentValue: string;
  idFile: string;
  name: string;
};

/**
 * The visible position of the meterai, in PDF points on `page` (1-based),
 * origin bottom-left and y up, as in the PDF itself. Confirmed against a
 * staging stamp on 21 December 2026, despite Peruri's example having
 * visLLY > visURY.
 */
export type StampBox = {
  page: number;
  visLLX: number;
  visLLY: number;
  visURX: number;
  visURY: number;
};

export type StampInput = {
  box: StampBox;
  /** Peruri-side path the stamped PDF is written to (`dest`). */
  destPath: string;
  idFile: string;
  reason: string;
  /** Serial number from generateSerialNumber (`refToken`). */
  serialNumber: string;
  /** Peruri-side path of the QR image (`spesimenPath`). */
  qrPath: string;
  /** Peruri-side path of the uploaded source PDF (`src`). */
  srcPath: string;
};

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | null {
  return value && typeof value === "object" ? (value as Json) : null;
}

// Most hosts answer with `statusCode`; the stamp host answers with
// `errorCode` (and `errorMessage`) instead.
function statusCodeOf(body: Json | null): string | null {
  const code = body?.statusCode ?? body?.errorCode;
  return typeof code === "string" ? code : null;
}

/** Follows a dotted path through nested objects, returning a string or "". */
function pickString(root: Json | null, path: readonly string[]): string {
  let current: unknown = root;

  for (const key of path) {
    current = asObject(current)?.[key];
  }

  return typeof current === "string" ? current : "";
}

function serverMessageOf(body: Json | null): string | undefined {
  const result = body?.result;

  if (typeof result === "string") {
    return result;
  }

  const object = asObject(result);
  const err = object?.err ?? object?.message;

  if (typeof err === "string") {
    return err;
  }

  if (typeof body?.errorMessage === "string" && body.errorMessage !== "-") {
    return body.errorMessage;
  }

  return typeof body?.message === "string" ? body.message : undefined;
}

export type EmeteraiClient = ReturnType<typeof createEmeteraiClient>;

export function createEmeteraiClient(
  config: EmeteraiConfig,
  deps: { fetch?: FetchLike; timeoutMs?: number } = {},
) {
  const doFetch = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const { baseUrls } = config;

  async function request(
    endpoint: EmeteraiEndpoint,
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    try {
      return await doFetch(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new EmeteraiTransportError(
        endpoint,
        `Could not reach the e-Meterai service (${endpoint}).`,
        { cause: error },
      );
    }
  }

  async function readJson(
    endpoint: EmeteraiEndpoint,
    response: Response,
  ): Promise<Json> {
    const text = await response.text();
    let parsed: unknown = null;

    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // Falls through to the error below.
    }

    const body = asObject(parsed);

    if (!body) {
      throw new EmeteraiTransportError(
        endpoint,
        `The e-Meterai service (${endpoint}) answered ${String(
          response.status,
        )} with no JSON.`,
      );
    }

    return body;
  }

  /** Throws EmeteraiError unless the body's statusCode is "00". */
  function assertOk(endpoint: EmeteraiEndpoint, body: Json): void {
    const code = statusCodeOf(body);

    if (code !== null && code !== "00") {
      throw new EmeteraiError(endpoint, code, {
        serverMessage: serverMessageOf(body),
      });
    }
  }

  async function login(): Promise<EmeteraiLogin> {
    const response = await request(
      "login",
      `${baseUrls.backend}/api/users/login`,
      {
        body: JSON.stringify({
          password: config.password,
          user: config.user,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      },
    );
    const body = await readJson("login", response);

    assertOk("login", body);

    const token = typeof body.token === "string" ? body.token : null;
    const userId = pickString(body, ["result", "data", "login", "user", "id"]);

    if (!token) {
      throw new EmeteraiError("login", statusCodeOf(body) ?? "99", {
        serverMessage: serverMessageOf(body),
      });
    }

    return { token, userId };
  }

  async function uploadDoc(
    token: string,
    file: { bytes: Uint8Array; filename: string },
  ): Promise<UploadedDocument> {
    const form = new FormData();
    const view = new Uint8Array(file.bytes);

    form.append(
      "file",
      new Blob([view], { type: "application/pdf" }),
      file.filename,
    );
    // The upload host needs the token both here and as a Bearer header.
    form.append("token", token);

    const response = await request(
      "uploadDoc",
      `${baseUrls.fileUpload}/uploaddoc2`,
      {
        body: form,
        headers: { authorization: `Bearer ${token}` },
        method: "POST",
      },
    );
    const body = await readJson("uploadDoc", response);

    const idFile = typeof body.id === "string" ? body.id : null;

    // A successful upload answers with the file id, not a statusCode "00".
    if (!idFile) {
      throw new EmeteraiError("uploadDoc", statusCodeOf(body) ?? "99", {
        serverMessage: serverMessageOf(body),
      });
    }

    return {
      idFile,
      name: typeof body.name === "string" ? body.name : file.filename,
    };
  }

  async function generateSerialNumber(
    token: string,
    input: GenerateSerialNumberInput,
  ): Promise<GeneratedSerialNumber> {
    const response = await request(
      "generateSerialNumber",
      `${baseUrls.stampV2}/chanel/stampv2`,
      {
        body: JSON.stringify({
          idfile: input.idFile,
          isUpload: true,
          namadoc: input.documentType,
          namafile: input.name,
          nilaidoc: input.documentValue,
          nodoc: input.documentNumber,
          snOnly: false,
          tgldoc: input.documentDate,
        }),
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        method: "POST",
      },
    );
    const body = await readJson("generateSerialNumber", response);

    assertOk("generateSerialNumber", body);

    const result = asObject(body.result);
    const serialNumber = typeof result?.sn === "string" ? result.sn : null;
    const qrFilename =
      typeof result?.filenameQR === "string" ? result.filenameQR : null;

    if (!serialNumber || !qrFilename) {
      throw new EmeteraiError("generateSerialNumber", "99", {
        serverMessage: serverMessageOf(body),
      });
    }

    return { qrFilename, serialNumber };
  }

  async function stamp(token: string, input: StampInput): Promise<void> {
    const response = await request(
      "stamp",
      `${baseUrls.stamp}/keystamp/adapter/docSigningZ`,
      {
        body: JSON.stringify({
          certificatelevel: "NOT_CERTIFIED",
          dest: input.destPath,
          docId: input.idFile,
          docpass: config.docPassword,
          jwToken: token,
          location: "JAKARTA",
          onPrem: false,
          profileName: "emeteraicertificateSigner",
          reason: input.reason,
          refToken: input.serialNumber,
          spesimenPath: input.qrPath,
          src: input.srcPath,
          visLLX: input.box.visLLX,
          visLLY: input.box.visLLY,
          visSignaturePage: input.box.page,
          visURX: input.box.visURX,
          visURY: input.box.visURY,
        }),
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        method: "POST",
      },
    );
    const body = await readJson("stamp", response);

    // Success is errorCode "00". Anything else, or no code at all, failed.
    if (statusCodeOf(body) !== "00") {
      throw new EmeteraiError("stamp", statusCodeOf(body) ?? "99", {
        serverMessage: serverMessageOf(body),
      });
    }
  }

  /**
   * The stamped PDF, by the upload's id. The `urlFile` the stamp call gives
   * back refuses every token it has been tried with, but this address,
   * with the token as a Bearer header, serves the stamped file (and refuses
   * a file that has not been stamped yet). Checked against staging on
   * 21 December 2026.
   */
  async function downloadStamped(
    token: string,
    idFile: string,
  ): Promise<Uint8Array> {
    const response = await request(
      "downloadStamped",
      `${baseUrls.fileUpload}/getfile3/${encodeURIComponent(idFile)}`,
      {
        headers: {
          accept: "application/pdf",
          authorization: `Bearer ${token}`,
        },
        method: "GET",
      },
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    const isPdf =
      bytes.length >= 4 &&
      new TextDecoder().decode(bytes.subarray(0, 4)) === "%PDF";

    if (response.ok && isPdf) {
      return bytes;
    }

    // Peruri answers a refusal with JSON, sometimes with a 200.
    let body: Json | null = null;

    try {
      body = asObject(JSON.parse(new TextDecoder().decode(bytes)));
    } catch {
      // Not JSON.
    }

    const code = statusCodeOf(body);

    if (code) {
      throw new EmeteraiError("downloadStamped", code, {
        serverMessage: serverMessageOf(body),
      });
    }

    throw new EmeteraiTransportError(
      "downloadStamped",
      `Downloading the stamped document failed (${String(response.status)}).`,
    );
  }

  async function listDocumentTypes(token: string): Promise<DocumentType[]> {
    const response = await request(
      "listDocumentTypes",
      `${baseUrls.stampV2}/jenisdoc`,
      {
        headers: { authorization: `Bearer ${token}` },
        method: "GET",
      },
    );
    const body = await readJson("listDocumentTypes", response);

    assertOk("listDocumentTypes", body);

    const result = Array.isArray(body.result) ? body.result : [];

    return result.flatMap((entry) => {
      const object = asObject(entry);
      const kode = object?.kode;
      const nama = object?.nama;

      return typeof kode === "string" && typeof nama === "string"
        ? [{ kode, nama }]
        : [];
    });
  }

  async function checkSaldo(token: string): Promise<Saldo> {
    const response = await request(
      "checkSaldo",
      `${baseUrls.backend}/function/saldopos`,
      {
        body: JSON.stringify({}),
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        method: "POST",
      },
    );
    const body = await readJson("checkSaldo", response);
    const result = asObject(body.result);
    const saldo = typeof result?.saldo === "number" ? result.saldo : 0;
    const notStamp = typeof result?.notstamp === "number" ? result.notstamp : 0;

    return { notStamp, saldo };
  }

  return {
    checkSaldo,
    downloadStamped,
    generateSerialNumber,
    listDocumentTypes,
    login,
    stamp,
    uploadDoc,
  };
}
