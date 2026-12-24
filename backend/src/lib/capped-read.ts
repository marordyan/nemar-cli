/**
 * Reading a response body with a byte ceiling, so a body larger than a caller can afford is never
 * held whole (#3300: one Worker invocation has 128 MB, shared by every job of a scheduled tick).
 */

/** The text of `response`, or null once it passes `max` bytes (the read is cancelled there). */
export async function readCappedText(response: Response, max: number): Promise<string | null> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
