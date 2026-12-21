/**
 * A random UUID (version 4), in the browser too.
 *
 * Browsers only offer crypto.randomUUID on HTTPS and localhost. A dev server
 * or install opened over plain HTTP at a network address has none, but does
 * have crypto.getRandomValues, which is just as random.
 */
export function createRandomId(
  source: Pick<Crypto, "getRandomValues"> &
    Partial<Pick<Crypto, "randomUUID">> = globalThis.crypto,
): string {
  if (typeof source.randomUUID === "function") {
    return source.randomUUID();
  }

  const bytes = source.getRandomValues(new Uint8Array(16));

  // The version (4) and variant bits that mark a random UUID.
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;

  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));

  return [
    hex.slice(0, 4),
    hex.slice(4, 6),
    hex.slice(6, 8),
    hex.slice(8, 10),
    hex.slice(10),
  ]
    .map((part) => part.join(""))
    .join("-");
}
