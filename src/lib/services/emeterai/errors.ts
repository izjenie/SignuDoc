// Errors from Peruri's e-Meterai API.
//
// Every endpoint answers with a `statusCode` string; "00" is success and the
// rest are failures whose meaning depends on the endpoint. EmeteraiError keeps
// the raw code and the endpoint so callers can act on a specific one — above
// all an exhausted quota on serial-number generation, which the "e-Meterai
// pending" fallback relies on.

export type EmeteraiEndpoint =
  | "login"
  | "uploadDoc"
  | "generateSerialNumber"
  | "stamp"
  | "downloadStamped"
  | "listDocumentTypes"
  | "checkSaldo";

/** statusCode from Generate Serial Number when the account is out of quota. */
export const QUOTA_EXHAUSTED_CODE = "93";

const MESSAGES: Partial<Record<EmeteraiEndpoint, Record<string, string>>> = {
  login: {
    "05": "The e-Meterai account email or password is wrong.",
    "07": "The e-Meterai account has not been verified yet.",
    "09": "Signing in to the e-Meterai service failed.",
    "25": "The e-Meterai account email or password is wrong.",
    "99": "Peruri's e-Meterai service had an internal error.",
  },
  uploadDoc: {
    "01": "Peruri refused the e-Meterai login token.",
    "99": "Peruri's e-Meterai service had an error while taking the document.",
  },
  generateSerialNumber: {
    "01": "Peruri refused the e-Meterai login token.",
    "90": "A required value was missing when asking for an e-Meterai serial number.",
    "91": "The e-Meterai account is not active.",
    "92": "The e-Meterai account was not found.",
    [QUOTA_EXHAUSTED_CODE]: "The e-Meterai quota has run out.",
    "94": "Peruri does not know this document type.",
    "96": "The document date must be in the form YYYY-MM-DD.",
    "99": "Peruri's e-Meterai service had an error while making a serial number.",
  },
  stamp: {
    "01": "Peruri refused the e-Meterai login token.",
    "07": "Peruri refused the e-Meterai serial number.",
    "81": "Peruri could not find the uploaded document to affix the e-Meterai to.",
    "90": "A required value was missing when affixing the e-Meterai.",
    "91": "Peruri could not find the e-Meterai signing profile.",
    "92": "Peruri could not process the document while affixing the e-Meterai.",
    "93": "Peruri could not read the e-Meterai certificate chain.",
    "94": "Peruri could not read the e-Meterai certificate.",
    "97": "Peruri's e-Meterai service had an error while affixing the e-Meterai.",
    "99": "Peruri's e-Meterai service had an error while affixing the e-Meterai.",
  },
  downloadStamped: {
    "01": "Peruri refused the e-Meterai login token while downloading the stamped document.",
    "02": "Peruri does not have a stamped document for this upload.",
  },
  listDocumentTypes: {
    "01": "Peruri returned no document types.",
    "99": "Peruri's e-Meterai service had an error while listing document types.",
  },
};

export class EmeteraiError extends Error {
  readonly code: string;
  readonly endpoint: EmeteraiEndpoint;
  /** The raw server message, when it gave one. */
  readonly serverMessage?: string;

  constructor(
    endpoint: EmeteraiEndpoint,
    code: string,
    options: { cause?: unknown; serverMessage?: string } = {},
  ) {
    const friendly =
      MESSAGES[endpoint]?.[code] ??
      `The e-Meterai service (${endpoint}) failed with code ${code}.`;

    super(friendly, { cause: options.cause });
    this.name = "EmeteraiError";
    this.code = code;
    this.endpoint = endpoint;
    this.serverMessage = options.serverMessage;
  }

  /** True when serial-number generation failed because quota ran out. */
  get isQuotaExhausted(): boolean {
    return (
      this.endpoint === "generateSerialNumber" &&
      this.code === QUOTA_EXHAUSTED_CODE
    );
  }
}

/** A network/parse failure, before any Peruri status code was read. */
export class EmeteraiTransportError extends Error {
  readonly endpoint: EmeteraiEndpoint;

  constructor(
    endpoint: EmeteraiEndpoint,
    message: string,
    options: { cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "EmeteraiTransportError";
    this.endpoint = endpoint;
  }
}
