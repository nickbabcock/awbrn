import type { BetterAuthOptions } from "better-auth/types";
import { describe, expect, it } from "vitest";
import devVarsExample from "../../.dev.vars.example?raw";
import wranglerConfig from "../../wrangler.jsonc?raw";
import { checkAuthDeployment, EXAMPLE_AUTH_SECRET } from "./deployment.ts";

const strongSecret = "k3Jx9vQ2mN8pR5tW1yB4cF7hL0sD6gA2eZ";
const devOptions: BetterAuthOptions = {
  baseURL: "http://localhost:5173",
  secret: EXAMPLE_AUTH_SECRET,
  advanced: { cookiePrefix: "awbrn" },
};

function production(baseURL: string | undefined, secret = strongSecret) {
  return checkAuthDeployment(
    { baseURL, secret, advanced: { cookiePrefix: "awbrn" } },
    { production: true },
  );
}

describe("checking auth's deployment", () => {
  it("leaves development as it is", () => {
    expect(checkAuthDeployment(devOptions, { production: false })).toBe(devOptions);
  });

  it("starts production on an https address with a strong secret, with secure cookies", () => {
    const options = production("https://play.example.com");

    expect(options.baseURL).toBe("https://play.example.com");
    expect(options.secret).toBe(strongSecret);
    expect(options.advanced).toEqual({ cookiePrefix: "awbrn", useSecureCookies: true });
  });

  it("refuses production with development's values", () => {
    expect(() => checkAuthDeployment(devOptions, { production: true })).toThrow(
      /AUTH_URL \(http:\/\/localhost:5173\) must start with https:\/\/[\s\S]*AUTH_SECRET is the example value/,
    );
  });

  it("refuses production on a plain http address", () => {
    expect(() => production("http://play.example.com")).toThrow(/must start with https:\/\//);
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
      expect(() => production(url), url).toThrow(/local or placeholder host/);
    }
  });

  it("refuses production with no address, or one that is not a URL", () => {
    expect(() => production(undefined)).toThrow(/AUTH_URL is not set/);
    expect(() => production("")).toThrow(/AUTH_URL is not set/);
    expect(() => production("play.example.com")).toThrow(/is not a URL/);
  });

  it("refuses the address wrangler.jsonc ships with until the owner sets one", () => {
    const shipped = /"AUTH_URL":\s*"([^"]*)"/.exec(wranglerConfig)?.[1];

    expect(shipped).toBeDefined();
    expect(() => production(shipped)).toThrow(/AUTH_URL/);
  });

  it("refuses production with no secret", () => {
    expect(() =>
      checkAuthDeployment({ baseURL: "https://play.example.com" }, { production: true }),
    ).toThrow(/AUTH_SECRET is not set/);
    expect(() => production("https://play.example.com", "")).toThrow(/AUTH_SECRET is not set/);
  });

  it("refuses the secret every checkout is handed", () => {
    const example = /^AUTH_SECRET=(.*)$/m.exec(devVarsExample)?.[1]?.trim();

    expect(example).toBe(EXAMPLE_AUTH_SECRET);
    expect(() => production("https://play.example.com", EXAMPLE_AUTH_SECRET)).toThrow(
      /AUTH_SECRET is the example value/,
    );
  });

  it("refuses a secret shorter than 32 characters", () => {
    expect(() => production("https://play.example.com", "a".repeat(31))).toThrow(
      /AUTH_SECRET is 31 characters; it needs at least 32/,
    );
    expect(production("https://play.example.com", "a".repeat(32)).secret).toBe("a".repeat(32));
  });

  it("never puts the secret in its error", () => {
    const secret = "short-but-private";

    expect(() => production("http://localhost", secret)).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining(secret) }),
    );
  });
});
