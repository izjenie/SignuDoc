// Errors from Peruri's e-Meterai API.
//
// Every endpoint answers with a `statusCode` string; "00" is success and the
// rest are failures whose meaning depends on the endpoint. EmeteraiError keeps
// the raw code and the endpoint so callers can act on a specific one — above
// all "kuota habis" on serial-number generation, which the "e-meterai
// tertunda" fallback relies on.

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
    "05": "Email atau kata sandi akun e-Meterai salah.",
    "07": "Akun e-Meterai belum diverifikasi.",
    "09": "Login e-Meterai gagal.",
    "25": "Email atau kata sandi akun e-Meterai salah.",
    "99": "Peruri sedang bermasalah (internal server error).",
  },
  uploadDoc: {
    "01": "Token e-Meterai ditolak. Akun mungkin belum diaktifkan untuk layanan On-Cloud.",
    "99": "Peruri sedang bermasalah saat mengunggah dokumen.",
  },
  generateSerialNumber: {
    "01": "Token e-Meterai tidak valid.",
    "90": "Ada data wajib yang kosong untuk generate nomor seri.",
    "91": "Akun e-Meterai tidak aktif.",
    "92": "Akun e-Meterai tidak ditemukan.",
    [QUOTA_EXHAUSTED_CODE]: "Kuota e-Meterai tidak mencukupi.",
    "94": "Kode jenis dokumen tidak dikenal.",
    "96": "Format tanggal dokumen salah (harus YYYY-MM-DD).",
    "99": "Peruri sedang bermasalah saat generate nomor seri.",
  },
  stamp: {
    "01": "Token e-Meterai tidak valid.",
    "07": "Nomor seri e-Meterai tidak valid.",
    "90": "Ada data wajib yang kosong untuk pembubuhan.",
    "91": "Profil sertifikat pembubuhan tidak ditemukan.",
    "92": "Peruri gagal memproses dokumen saat pembubuhan.",
    "93": "Peruri gagal membaca rantai sertifikat.",
    "94": "Peruri gagal membaca sertifikat.",
    "97": "Peruri sedang bermasalah saat pembubuhan.",
    "99": "Peruri sedang bermasalah saat pembubuhan.",
  },
  listDocumentTypes: {
    "01": "Daftar jenis dokumen tidak ditemukan.",
    "99": "Peruri sedang bermasalah saat mengambil jenis dokumen.",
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
      `Panggilan e-Meterai (${endpoint}) gagal dengan kode ${code}.`;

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
