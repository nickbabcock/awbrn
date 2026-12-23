import type { BetterAuthOptions } from "better-auth/types";

/**
 * The secret `.dev.vars.example` hands every checkout. Anyone who has read the
 * repository knows it, so a production build must never sign with it.
 */
export const EXAMPLE_AUTH_SECRET = "local-dev-secret-not-for-production-use";

/** The shortest secret a production build accepts: `openssl rand -base64 32` is 44. */
export const MIN_AUTH_SECRET_LENGTH = 32;

/** What a build runs as. */
export interface AuthDeploymentMode {
  /** Built by `vite build` rather than served by `vite dev` or the tests. */
  production: boolean;
  /**
   * `AUTH_LOCAL_PREVIEW=true`, which `pnpm run preview` builds with: a
   * production build run on this machine, signing in at a loopback `AUTH_URL`.
   * No other mode of cloudflare.config.ts sets it, and with any other address
   * it stops auth instead.
   */
  localPreview: boolean;
}

/**
 * The auth options a build runs with, once its deployment has been checked.
 *
 * Development runs on `http://localhost` with a secret from `.dev.vars`, and
 * is handed back as it is. A production build refuses to start auth on a
 * deploy that still carries development values: a session cookie sent over
 * plain http, or signed with a secret anyone can find, is one an attacker can
 * read or forge. Rather than leave better-auth to warn and carry on, it logs
 * every value to fix and throws. The thrown message is generic, because a page
 * that fails shows it to the visitor. Its cookies also go out only over HTTPS,
 * under the `__Secure-` prefix, whatever `AUTH_URL` says.
 *
 * A local preview of a production build may sign in at a loopback address over
 * plain http. Its secret is checked all the same. Even if the flag reached a
 * real deploy, auth would trust only that loopback origin, so no one could
 * sign in from the site's own address.
 */
export function checkAuthDeployment(
  options: BetterAuthOptions,
  { production, localPreview }: AuthDeploymentMode,
): BetterAuthOptions {
  if (!production) {
    return options;
  }

  const problems = [
    ...(localPreview ? localPreviewUrlProblems(options.baseURL) : authUrlProblems(options.baseURL)),
    ...authSecretProblems(options.secret),
  ];
  if (problems.length > 0) {
    console.error(
      `Auth is not configured for production, so it will not start:\n${problems
        .map((problem) => `- ${problem}`)
        .join("\n")}`,
    );
    throw new Error("Auth is not configured for production; see the server log.");
  }

  if (localPreview) {
    return options;
  }
  return { ...options, advanced: { ...options.advanced, useSecureCookies: true } };
}

function localPreviewUrlProblems(baseURL: BetterAuthOptions["baseURL"]): string[] {
  const url = typeof baseURL === "string" ? URL.parse(baseURL) : null;
  if (url && isLoopbackHost(url.hostname)) {
    return [];
  }
  return [
    `AUTH_LOCAL_PREVIEW is set, but AUTH_URL (${String(baseURL)}) is not a loopback address. It is only for running a production build on this machine; remove it from any deploy.`,
  ];
}

function authUrlProblems(baseURL: BetterAuthOptions["baseURL"]): string[] {
  if (typeof baseURL !== "string" || baseURL === "") {
    return ["AUTH_URL is not set. Set it to the site's https:// address in cloudflare.config.ts."];
  }

  let url: URL;
  try {
    url = new URL(baseURL);
  } catch {
    return [`AUTH_URL (${JSON.stringify(baseURL)}) is not a URL.`];
  }

  const problems: string[] = [];
  if (url.protocol !== "https:") {
    problems.push(`AUTH_URL (${baseURL}) must start with https://.`);
  }
  if (isLocalOrPlaceholderHost(url.hostname)) {
    problems.push(
      `AUTH_URL (${baseURL}) names a local or placeholder host. Set it to the site's public address.`,
    );
  }
  return problems;
}

/**
 * A host no visitor reaches the site at: this machine, or a name reserved so
 * that it never resolves (RFC 6761), such as the `.invalid` placeholder that
 * cloudflare.config.ts ships with.
 */
function isLocalOrPlaceholderHost(hostname: string): boolean {
  const host = normalHost(hostname);
  return (
    isLoopbackHost(host) ||
    host.endsWith(".localhost") ||
    host === "invalid" ||
    host.endsWith(".invalid") ||
    host === "0.0.0.0" ||
    host === "[::]"
  );
}

/** This machine, as a browser reaches it. */
function isLoopbackHost(hostname: string): boolean {
  const host = normalHost(hostname);
  return host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

function normalHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, "");
}

function authSecretProblems(secret: string | undefined): string[] {
  if (!secret) {
    return [
      "AUTH_SECRET is not set. Run `cf workers secrets update AUTH_SECRET --worker awbrn-web --type secret_text`.",
    ];
  }
  if (secret === EXAMPLE_AUTH_SECRET) {
    return ["AUTH_SECRET is the example value from .dev.vars.example. Generate a new one."];
  }
  if (secret.length < MIN_AUTH_SECRET_LENGTH) {
    return [
      `AUTH_SECRET is ${secret.length} characters; it needs at least ${MIN_AUTH_SECRET_LENGTH}. Generate one with \`openssl rand -base64 32\`.`,
    ];
  }
  return [];
}
