// The document types Peruri's e-Meterai service knows, as its "Jenis
// Document" API returned them on 2026-12-20 (the same list on staging and
// production). `kode` is the tax code sent as `namadoc` when a serial number
// is generated; several names share one code.
//
// Kept here rather than fetched each time the editor opens: the list changes
// rarely, and the editor should not wait on, or fail with, Peruri. Refresh it
// from `client.listDocumentTypes()` if Peruri adds a type.
//
// The order is the one the sender sees: agreements and letters first.

export type EmeteraiDocumentType = {
  kode: string;
  nama: string;
};

export const EMETERAI_DOCUMENT_TYPES: readonly EmeteraiDocumentType[] = [
  { kode: "3", nama: "Surat Perjanjian" },
  { kode: "3", nama: "Surat Pernyataan" },
  { kode: "3", nama: "Surat Keterangan" },
  { kode: "3", nama: "Surat Lainnya" },
  { kode: "2", nama: "Dokumen Transaksi" },
  { kode: "2", nama: "Surat Berharga" },
  { kode: "2", nama: "Akta Notaris" },
  { kode: "2", nama: "Akta Pejabat" },
  { kode: "2", nama: "Dokumen Lelang" },
  { kode: "4a", nama: "Dokumen penerimaan uang (lebih dari 5 juta)" },
  { kode: "4a", nama: "Dokumen pernyataan jumlah uang lebih dari 5jt" },
  { kode: "4b", nama: "Dokumen pelunasan utang (lebih dari 5 juta)" },
  { kode: "2", nama: "Dokumen lain-lain" },
];

export const DEFAULT_EMETERAI_DOCUMENT_TYPE: EmeteraiDocumentType =
  EMETERAI_DOCUMENT_TYPES[0]!;

/** The known type with this code and name, or null. */
export function findEmeteraiDocumentType(
  kode: string,
  nama: string,
): EmeteraiDocumentType | null {
  return (
    EMETERAI_DOCUMENT_TYPES.find(
      (type) => type.kode === kode && type.nama === nama,
    ) ?? null
  );
}
