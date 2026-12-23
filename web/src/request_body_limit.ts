/**
 * The largest real body is a full 64x64 map with a unit on every tile, about
 * 850 KiB. TanStack Start bounds a GET server function's payload itself, but
 * reads a POST body whole.
 */
export const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

function tooLarge(): Response {
  return new Response("Payload Too Large", { status: 413 });
}

/**
 * The request, or a 413 when its body is too large.
 *
 * A declared length is trusted, since the platform holds the body to it. A body
 * without one is read up to the limit and handed on in a copy of the request.
 */
export async function limitRequestBody(
  request: Request,
  maxBytes = MAX_REQUEST_BODY_BYTES,
): Promise<Request | Response> {
  if (request.body === null) return request;

  const declared = request.headers.get("Content-Length");
  if (declared !== null) {
    const length = Number(declared);
    if (!/^\d+$/.test(declared) || length > maxBytes) return tooLarge();
    return request;
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return tooLarge();
    }
    chunks.push(value);
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new Request(request, { method: request.method, body });
}
