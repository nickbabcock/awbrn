import { createCsrfMiddleware, createStart } from "@tanstack/react-start";
import { serverErrorMiddleware } from "#/server_error_middleware.ts";

const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === "serverFn",
});

// The response headers every page and API route carries are added around the
// whole worker, in src/server.ts (see src/security_headers.ts), so that a
// response Start never sees (a refused socket) carries them too.
export const startInstance = createStart(() => ({
  requestMiddleware: [csrfMiddleware],
  functionMiddleware: [serverErrorMiddleware],
}));
