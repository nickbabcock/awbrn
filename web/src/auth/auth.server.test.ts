import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAuth } from "./auth.server.ts";

describe("getAuth", () => {
  // Better Auth rejects every request when the Drizzle schema has a column it
  // does not expect, so this guards schema drift across Better Auth upgrades.
  it("signs up and signs in against the migrated schema", async () => {
    const auth = getAuth();
    const credentials = { email: "player@example.com", password: "correct-horse-battery" };

    const signUp = await auth.api.signUpEmail({ body: { ...credentials, name: "player" } });
    const signIn = await auth.api.signInEmail({ body: credentials });

    expect(signIn.user.id).toBe(signUp.user.id);
  });
});

describe("the address a session records", () => {
  it("is the one Cloudflare saw, not one the client forwarded", async () => {
    const email = `address-${crypto.randomUUID()}@example.com`;
    const response = await getAuth().handler(
      new Request("http://localhost:5173/api/auth/sign-up/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "CF-Connecting-IP": "203.0.113.50",
          "X-Forwarded-For": "198.51.100.1",
        },
        body: JSON.stringify({ email, password: "correct-horse-battery", name: "address" }),
      }),
    );
    expect(response.status).toBe(200);

    const row = await env.DB.prepare(
      "SELECT session.ipAddress FROM session JOIN user ON user.id = session.userId WHERE user.email = ?",
    )
      .bind(email)
      .first<{ ipAddress: string | null }>();
    expect(row?.ipAddress).toBe("203.0.113.50");
  });
});
