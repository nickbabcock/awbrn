/**
 * The largest request body the site reads.
 *
 * The biggest thing a page sends is a map from the editor: a full 64x64
 * board, serialized the way a server function sends it, is about 64 KiB, and
 * with a unit on every tile about 850 KiB. Nothing else comes close. TanStack
 * Start bounds the payload of a GET server function to about the same size,
 * but reads a POST body whole, however large it is.
 */
export const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

function tooLarge(): Response {
  return new Response("Payload Too Large", { status: 413 });
}

/**
 * The request, or a 413 when its body is larger than the site reads.
 *
 * A declared length is checked without reading anything: the platform holds
 * the body to it. A body sent without one is read up to the limit and handed
 * on in a copy of the request, so a client cannot get past the check by
 * leaving the length out.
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
