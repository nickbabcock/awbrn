import { describe, expect, it } from "vitest";
import { limitRequestBody } from "./request_body_limit.ts";

function post(body: BodyInit, headers: HeadersInit = {}): Request {
  return new Request("http://localhost/_serverFn/x", { method: "POST", body, headers });
}

/** A body sent in pieces, with no length declared. */
function streamed(sizes: number[]): Request {
  return post(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const size of sizes) controller.enqueue(new Uint8Array(size).fill(97));
        controller.close();
      },
    }),
  );
}

describe("limitRequestBody", () => {
  it("passes on a body whose declared length is within the limit, unread", async () => {
    const request = post("x".repeat(100), { "Content-Length": "100" });
    expect(await limitRequestBody(request, 100)).toBe(request);
  });

  it.each(["101", "1e3"])("refuses a declared length of %s, unread", async (length) => {
    const request = post("x", { "Content-Length": length });
    expect(await limitRequestBody(request, 100)).toMatchObject({ status: 413 });
    expect(request.bodyUsed).toBe(false);
  });

  it("passes on a streamed body within the limit, whole", async () => {
    const result = (await limitRequestBody(streamed([40, 60]), 100)) as Request;
    expect(result.method).toBe("POST");
    expect(await result.text()).toBe("a".repeat(100));
  });

  it("refuses a streamed body once it passes the limit", async () => {
    expect(await limitRequestBody(streamed([60, 60]), 100)).toMatchObject({ status: 413 });
  });
});
