import type { BetterAuthOptions } from "better-auth/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import devVarsExample from "../../.dev.vars.example?raw";
import config from "../../cloudflare.config.ts";
import { checkAuthDeployment, EXAMPLE_AUTH_SECRET } from "./deployment.ts";

const strongSecret = "k3Jx9vQ2mN8pR5tW1yB4cF7hL0sD6gA2eZ";
const devOptions: BetterAuthOptions = {
  baseURL: "http://localhost:5173",
  secret: EXAMPLE_AUTH_SECRET,
  advanced: { cookiePrefix: "awbrn" },
};
const deployed = { production: true, localPreview: false };
const preview = { production: true, localPreview: true };

function production(baseURL: string | undefined, secret = strongSecret, mode = deployed) {
  return checkAuthDeployment({ baseURL, secret, advanced: { cookiePrefix: "awbrn" } }, mode);
}

/**
 * What a refused deployment logs. The error it throws says only where to look,
 * since a page that fails shows its message to the visitor.
 */
function refusal(start: () => unknown): string {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(start).toThrow(
      expect.objectContaining({
        message: "Auth is not configured for production; see the server log.",
      }),
    );
    expect(log).toHaveBeenCalledOnce();
    return String(log.mock.calls[0]?.[0]);
  } finally {
    log.mockRestore();
  }
}

/** The Worker a build in this mode makes. */
function workerBuiltWith(mode: string) {
  return config({ mode, isPreview: mode === "preview" }).worker;
}

/** The bindings a build in this mode is given. */
function builtWith(mode: string) {
  return workerBuiltWith(mode).env;
}

describe("checking auth's deployment", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("leaves development as it is", () => {
    expect(checkAuthDeployment(devOptions, { production: false, localPreview: false })).toBe(
      devOptions,
    );
    expect(checkAuthDeployment(devOptions, { production: false, localPreview: true })).toBe(
      devOptions,
    );
  });

  it("starts production on an https address with a strong secret, with secure cookies", () => {
    const options = production("https://play.example.com");

    expect(options.baseURL).toBe("https://play.example.com");
    expect(options.secret).toBe(strongSecret);
    expect(options.advanced).toEqual({ cookiePrefix: "awbrn", useSecureCookies: true });
  });

  it("refuses production with development's values", () => {
    expect(refusal(() => checkAuthDeployment(devOptions, deployed))).toMatch(
      /AUTH_URL \(http:\/\/localhost:5173\) must start with https:\/\/[\s\S]*AUTH_SECRET is the example value/,
    );
  });

  it("refuses production on a plain http address", () => {
    expect(refusal(() => production("http://play.example.com"))).toMatch(
      /must start with https:\/\//,
    );
  });

  it("refuses production on a local or placeholder host", () => {
    for (const url of [
      "https://localhost",
      "https://localhost:5173",
      "https://app.localhost",
      "https://LOCALHOST.",
      "https://127.0.0.1",
      "https://127.1.2.3:8443",
      "https://[::1]",
      "https://0.0.0.0",
      "https://replace-me.invalid",
    ]) {
      expect(
        refusal(() => production(url)),
        url,
      ).toMatch(/local or placeholder host/);
    }
  });

  it("refuses production with no address, or one that is not a URL", () => {
    expect(refusal(() => production(undefined))).toMatch(/AUTH_URL is not set/);
    expect(refusal(() => production(""))).toMatch(/AUTH_URL is not set/);
    expect(refusal(() => production("play.example.com"))).toMatch(/is not a URL/);
  });

  it("starts production on the config's address", () => {
    const shipped = builtWith("production").AUTH_URL.value;

    expect(production(shipped).baseURL).toBe(shipped);
  });

  it("refuses production with no secret", () => {
    expect(
      refusal(() => checkAuthDeployment({ baseURL: "https://play.example.com" }, deployed)),
    ).toMatch(/AUTH_SECRET is not set\. Run `cf .* --type secret_text`/);
    expect(refusal(() => production("https://play.example.com", ""))).toMatch(
      /AUTH_SECRET is not set/,
    );
  });

  it("refuses the secret every checkout is handed", () => {
    const example = /^AUTH_SECRET=(.*)$/m.exec(devVarsExample)?.[1]?.trim();

    expect(example).toBe(EXAMPLE_AUTH_SECRET);
    expect(refusal(() => production("https://play.example.com", EXAMPLE_AUTH_SECRET))).toMatch(
      /AUTH_SECRET is the example value/,
    );
  });

  it("refuses a secret shorter than 32 characters", () => {
    expect(refusal(() => production("https://play.example.com", "a".repeat(31)))).toMatch(
      /AUTH_SECRET is 31 characters; it needs at least 32/,
    );
    expect(production("https://play.example.com", "a".repeat(32)).secret).toBe("a".repeat(32));
  });

  it("never puts the secret in its log or its error", () => {
    const secret = "short-but-private";

    expect(refusal(() => production("http://localhost", secret))).not.toContain(secret);
  });

  it("lets a local preview sign in at a loopback address over http", () => {
    for (const url of ["http://localhost:4173", "http://127.0.0.1:4173", "https://[::1]:4173"]) {
      const options = production(url, strongSecret, preview);

      expect(options.baseURL, url).toBe(url);
      expect(options.advanced, url).toEqual({ cookiePrefix: "awbrn" });
    }
  });

  it("refuses a local preview flag anywhere but a loopback address", () => {
    for (const url of [
      "https://play.example.com",
      "https://replace-me.invalid",
      "http://app.localhost:4173",
      "http://0.0.0.0:4173",
      "not a url",
    ]) {
      expect(
        refusal(() => production(url, strongSecret, preview)),
        url,
      ).toMatch(/AUTH_LOCAL_PREVIEW is set, but AUTH_URL .* is not a loopback address/);
    }
    expect(refusal(() => production(undefined, strongSecret, preview))).toMatch(
      /AUTH_LOCAL_PREVIEW is set/,
    );
  });

  it("checks a local preview's secret all the same", () => {
    expect(
      refusal(() => production("http://localhost:4173", EXAMPLE_AUTH_SECRET, preview)),
    ).toMatch(/AUTH_SECRET is the example value/);
  });

  it("sets the local preview flag only in a build for this machine", () => {
    expect(builtWith("production").AUTH_LOCAL_PREVIEW).toBe(false);

    const { AUTH_URL, AUTH_LOCAL_PREVIEW } = builtWith("local-preview");
    expect(AUTH_LOCAL_PREVIEW).toMatchObject({ value: "true" });
    expect(production(AUTH_URL.value, strongSecret, preview).baseURL).toBe(AUTH_URL.value);
  });

  it("claims the site's domain only for production", () => {
    const { domains, env } = workerBuiltWith("production");

    expect(domains).toEqual([new URL(env.AUTH_URL.value).hostname]);
    expect(workerBuiltWith("local-preview").domains).toEqual([]);
  });

  // Both builds go to the one folder that `cf deploy --prebuilt` ships.
  it("names a local build's Worker apart from the site's", () => {
    expect(workerBuiltWith("local-preview").name).toBe("awbrn-web-local");
    expect(workerBuiltWith("production").name).toBe("awbrn-web");
  });

  it("gives a preview its own address and nothing of production's", () => {
    vi.stubEnv("PREVIEW_URL", "https://pr-7-awbrn-preview.example.workers.dev");
    vi.stubEnv("PREVIEW_DB_ID", "preview-db");
    const previewWorker = workerBuiltWith("preview");
    const site = workerBuiltWith("production");

    expect(production(previewWorker.env.AUTH_URL.value).baseURL).toBe(
      "https://pr-7-awbrn-preview.example.workers.dev",
    );
    expect(previewWorker.name).not.toBe(site.name);
    for (const [name, binding] of Object.entries(previewWorker.env)) {
      // A secret's value and the assets come with the deploy.
      if (!binding || binding.type === "secret" || binding.type === "assets") continue;
      expect(binding, name).not.toEqual(site.env[name as keyof typeof site.env]);
    }
  });

  // From a preview, such a binding reaches the deployed Worker's objects.
  it("binds no Durable Object by its Worker's name", () => {
    for (const binding of Object.values(builtWith("production"))) {
      expect(binding).not.toMatchObject({ type: "durable-object" });
    }
  });

  it("refuses a preview build that lacks its database, or that could be deployed as the site", () => {
    vi.stubEnv("PREVIEW_URL", "https://pr-7-awbrn-preview.example.workers.dev");
    expect(() => workerBuiltWith("preview")).toThrow("PREVIEW_DB_ID");
    expect(() => config({ mode: "preview", isPreview: false })).toThrow("--mode preview");
    expect(() => config({ mode: "production", isPreview: true })).toThrow("--mode preview");
  });
});
