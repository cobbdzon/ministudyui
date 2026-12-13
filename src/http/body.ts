// Streamed, byte-counted request-body reads. The decision is always made on
// bytes actually received, never on a client-supplied Content-Length.

export const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;

export async function readBytesCapped(
  source: Request | ReadableStream<Uint8Array> | null | undefined,
  max: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const body = source instanceof Request ? source.body : source;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.length;
        if (total > max) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        chunks.push(value);
      }
    }
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  const out: Uint8Array<ArrayBuffer> = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}

export async function readTextCapped(
  source: Request | ReadableStream<Uint8Array> | null | undefined,
  max: number,
): Promise<string | null> {
  const bytes = await readBytesCapped(source, max);
  return bytes === null ? null : new TextDecoder().decode(bytes);
}
