import type { BetterAuthOptions } from "better-auth/types";

/**
 * The secret `.dev.vars.example` hands every checkout. Anyone who has read the
 * repository knows it, so a production build must never sign with it.
 */
export const EXAMPLE_AUTH_SECRET = "local-dev-secret-not-for-production-use";

/** The shortest secret a production build accepts: `openssl rand -base64 32` is 44. */
export const MIN_AUTH_SECRET_LENGTH = 32;

/**
 * The auth options a build runs with, once its deployment has been checked.
 *
 * Development runs on `http://localhost` with a secret from `.dev.vars`, and
 * is handed back as it is. A production build refuses to start auth on a
 * deploy that still carries development values: a session cookie sent over
 * plain http, or signed with a secret anyone can find, is one an attacker can
 * read or forge. The error names every value to fix, rather than leaving
 * better-auth to warn and carry on. Its cookies also go out only over HTTPS,
 * under the `__Secure-` prefix, whatever `AUTH_URL` says.
 */
export function checkAuthDeployment(
  options: BetterAuthOptions,
  { production }: { production: boolean },
): BetterAuthOptions {
  if (!production) {
    return options;
  }

  const problems = [...authUrlProblems(options.baseURL), ...authSecretProblems(options.secret)];
  if (problems.length > 0) {
    throw new Error(
      `Auth is not configured for production, so it will not start:\n${problems
        .map((problem) => `- ${problem}`)
        .join("\n")}\nSee web/DEPLOY.md.`,
    );
  }

  return { ...options, advanced: { ...options.advanced, useSecureCookies: true } };
}

function authUrlProblems(baseURL: BetterAuthOptions["baseURL"]): string[] {
  if (typeof baseURL !== "string" || baseURL === "") {
    return ["AUTH_URL is not set. Set it to the site's https:// address in wrangler.jsonc."];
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
 * wrangler.jsonc ships with.
 */
function isLocalOrPlaceholderHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "invalid" ||
    host.endsWith(".invalid") ||
    host === "0.0.0.0" ||
    host === "[::1]" ||
    host === "[::]" ||
    /^127\.\d+\.\d+\.\d+$/.test(host)
  );
}

function authSecretProblems(secret: string | undefined): string[] {
  if (!secret) {
    return ["AUTH_SECRET is not set. Run `wrangler secret put AUTH_SECRET`."];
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
