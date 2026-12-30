/** A UUIDv7 (RFC 9562): random, and sorted by the time it was made. */
export function uuidv7(now: number): string {
  const time = now.toString(16).padStart(12, "0");
  // The rest of a random UUID already has the variant bits.
  return `${time.slice(0, 8)}-${time.slice(8)}-7${crypto.randomUUID().slice(15)}`;
}
