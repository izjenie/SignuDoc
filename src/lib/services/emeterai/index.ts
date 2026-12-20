import {
  createEmeteraiClient,
  type EmeteraiClient,
  type FetchLike,
  type StampBox,
} from "./client.ts";
import { readEmeteraiConfig, type EmeteraiConfig } from "./config.ts";

export {
  createEmeteraiClient,
  type EmeteraiClient,
  type DocumentType,
  type Saldo,
  type StampBox,
} from "./client.ts";
export {
  DEFAULT_EMETERAI_MODE,
  EMETERAI_MODES,
  isEmeteraiEnabled,
  readEmeteraiConfig,
  type EmeteraiConfig,
  type EmeteraiMode,
} from "./config.ts";
export {
  EmeteraiError,
  EmeteraiTransportError,
  QUOTA_EXHAUSTED_CODE,
} from "./errors.ts";

/** Peruri's own share folder, where it keeps uploaded and stamped files. */
const SHARE_FOLDER = "/sharefolder";

/**
 * The Peruri-side file paths a stamp call refers to, built from the upload id
 * and QR file name the earlier steps returned.
 *
 * NOTE: this path convention follows Peruri's On-Cloud Postman collection and
 * has NOT yet been confirmed against a live stamp (the test account is not
 * On-Cloud-enabled and staging quota is 0). `src` in particular is a best
 * guess — Peruri also receives `docId`, so it may locate the source by id
 * regardless. Verify all three once a staging stamp succeeds.
 */
export function buildStampPaths(
  idFile: string,
  qrFilename: string,
): { destPath: string; qrPath: string; srcPath: string } {
  return {
    destPath: `${SHARE_FOLDER}/final_${idFile}.pdf`,
    qrPath: `${SHARE_FOLDER}/${qrFilename}`,
    srcPath: `${SHARE_FOLDER}/${idFile}.pdf`,
  };
}

export type StampDocumentRequest = {
  /** The visible meterai box (page + PDF-point coordinates). */
  box: StampBox;
  /** `tgldoc`: document date, "YYYY-MM-DD". */
  documentDate: string;
  /** `nodoc`: the document's own number/reference. */
  documentNumber: string;
  /** Tax code of the document type (`namadoc`), e.g. "4b". */
  documentType: string;
  /** `nilaidoc`: stamp-duty value, e.g. "10000". */
  documentValue: string;
  filename: string;
  /**
   * Called as soon as Peruri has made the serial number, before stamping.
   * Making it uses one e-Meterai from the quota, so the caller should keep
   * it: a later try can then carry on from it with `resume`.
   */
  onSerialNumber?: (serial: StampSerial) => Promise<void> | void;
  pdf: Uint8Array;
  /** Shown on the certificate; defaults to the document type name. */
  reason?: string;
  /**
   * A serial number an earlier try made for this same document. The upload
   * and the serial-number call are skipped, so no second e-Meterai is used.
   */
  resume?: StampSerial;
};

/** A serial number, with what Peruri needs to stamp with it. */
export type StampSerial = {
  /** Peruri's id for the uploaded file. */
  idFile: string;
  qrFilename: string;
  serialNumber: string;
};

export type StampDocumentResult = {
  serialNumber: string;
  stampedPdf: Uint8Array;
};

/**
 * Runs the whole On-Cloud flow for one document: log in, upload, generate a
 * serial number, stamp, and download the stamped PDF. Each step throws an
 * EmeteraiError on a Peruri failure (e.g. `isQuotaExhausted` when quota ran
 * out), which the caller maps to a pending/failed state.
 */
export async function stampDocument(
  client: EmeteraiClient,
  request: StampDocumentRequest,
): Promise<StampDocumentResult> {
  const { token } = await client.login();
  let serial = request.resume;

  if (!serial) {
    const uploaded = await client.uploadDoc(token, {
      bytes: request.pdf,
      filename: request.filename,
    });
    const generated = await client.generateSerialNumber(token, {
      documentDate: request.documentDate,
      documentNumber: request.documentNumber,
      documentType: request.documentType,
      documentValue: request.documentValue,
      idFile: uploaded.idFile,
      name: uploaded.name,
    });

    serial = {
      idFile: uploaded.idFile,
      qrFilename: generated.qrFilename,
      serialNumber: generated.serialNumber,
    };
    await request.onSerialNumber?.(serial);
  }

  const paths = buildStampPaths(serial.idFile, serial.qrFilename);

  const { urlFile } = await client.stamp(token, {
    box: request.box,
    destPath: paths.destPath,
    idFile: serial.idFile,
    qrPath: paths.qrPath,
    reason: request.reason ?? "Pembubuhan e-Meterai",
    serialNumber: serial.serialNumber,
    srcPath: paths.srcPath,
  });

  const stampedPdf = await client.downloadStamped(urlFile);

  return { serialNumber: serial.serialNumber, stampedPdf };
}

/**
 * Builds a client from the install's env configuration, or returns null when
 * e-Meterai is not set up. A custom fetch can be injected for tests.
 */
export function createConfiguredEmeteraiClient(
  deps: { config?: EmeteraiConfig | null; fetch?: FetchLike } = {},
): EmeteraiClient | null {
  const config = deps.config === undefined ? readEmeteraiConfig() : deps.config;

  return config ? createEmeteraiClient(config, { fetch: deps.fetch }) : null;
}
