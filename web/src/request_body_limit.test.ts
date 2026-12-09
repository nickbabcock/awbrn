import { describe, expect, it } from "vitest";
import { limitRequestBody, MAX_REQUEST_BODY_BYTES } from "./request_body_limit.ts";

function post(body: BodyInit, headers: HeadersInit = {}): Request {
  return new Request("http://localhost/_serverFn/x", { method: "POST", body, headers });
}

/** A body sent in pieces, with no length declared. */
function streamed(sizes: number[]): Request {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const size of sizes) controller.enqueue(new Uint8Array(size).fill(97));
      controller.close();
    },
  });
  const request = post(stream);
  expect(request.headers.get("Content-Length")).toBeNull();
  return request;
}

describe("limitRequestBody", () => {
  it("passes a request with no body", async () => {
    const request = new Request("http://localhost/");
    expect(await limitRequestBody(request)).toBe(request);
  });

  it("passes a body within the declared limit untouched", async () => {
    const request = post("x".repeat(100), { "Content-Length": "100" });
    expect(await limitRequestBody(request, 100)).toBe(request);
  });

  it("refuses a declared length over the limit without reading the body", async () => {
    const request = post("x".repeat(101), { "Content-Length": "101" });
    const result = await limitRequestBody(request, 100);
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(413);
    expect(request.bodyUsed).toBe(false);
  });

  it("refuses a malformed declared length", async () => {
    const result = await limitRequestBody(post("x", { "Content-Length": "1e3" }), 100);
    expect((result as Response).status).toBe(413);
  });

  it("reads a streamed body up to the limit and hands on a copy", async () => {
    const result = await limitRequestBody(streamed([40, 60]), 100);
    expect(result).toBeInstanceOf(Request);
    expect(await (result as Request).text()).toBe("a".repeat(100));
    expect((result as Request).method).toBe("POST");
  });

  it("refuses a streamed body once it passes the limit", async () => {
    const result = await limitRequestBody(streamed([60, 60]), 100);
    expect((result as Response).status).toBe(413);
  });

  it("holds the site to one mebibyte", () => {
    expect(MAX_REQUEST_BODY_BYTES).toBe(1024 * 1024);
  });
});
