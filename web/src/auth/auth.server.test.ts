import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { getAuth } from "./auth.server.ts";
import { displayNameKey, DISPLAY_NAME_COOLDOWN_MS } from "./display_name.ts";

let accounts = 0;

/** A new account, and the headers of its signed-in session. */
async function signUp(name: string) {
  const email = `player-${++accounts}-${crypto.randomUUID()}@example.com`;
  const result = await getAuth().api.signUpEmail({
    body: { email, name, password: "correct-horse-battery" },
    returnHeaders: true,
  });
  const cookie = result.headers.getSetCookie().map((line) => line.split(";")[0]);
  return {
    userId: result.response.user.id,
    headers: new Headers({ cookie: cookie.join("; ") }),
  };
}

function rename(headers: Headers, name: string) {
  return getAuth().api.updateUser({ body: { name }, headers });
}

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

describe("display names", () => {
  it("stores the name normalized at sign-up", async () => {
    const { userId } = await signUp("  Olaf   Fan ");
    const row = await env.DB.prepare("SELECT name, nameKey FROM user WHERE id = ?")
      .bind(userId)
      .first();
    expect(row).toEqual({ name: "Olaf Fan", nameKey: "01AFFAN" });
  });

  it("turns away a name another player reads as", async () => {
    await signUp("Sonja Prime");
    await expect(signUp("sonja_prime")).rejects.toThrow("That name is taken");
  });

  it("turns away a reserved name the client never checked", async () => {
    await expect(signUp("Moderator")).rejects.toThrow("That name is reserved");
  });

  it("lets a player rename once, then holds the next rename", async () => {
    const { userId, headers } = await signUp("Eagle One");

    await rename(headers, "Eagle Two");
    await expect(rename(headers, "Eagle Three")).rejects.toThrow("once every 30 days");

    const row = await env.DB.prepare("SELECT name FROM user WHERE id = ?").bind(userId).first();
    expect(row).toEqual({ name: "Eagle Two" });
  });

  it("takes only one of two renames sent at once", async () => {
    const { headers } = await signUp("Racing One");
    const sent = await Promise.allSettled([
      rename(headers, "Racing Two"),
      rename(headers, "Racing Three"),
    ]);
    expect(sent.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  it("frees the old name, and takes a rename again after the wait", async () => {
    const { userId, headers } = await signUp("Waiting One");
    await rename(headers, "Waiting Two");
    await expect(signUp("Waiting One")).resolves.toBeTruthy();

    const renamedAt = Math.floor((Date.now() - DISPLAY_NAME_COOLDOWN_MS) / 1000) - 60;
    await env.DB.prepare("UPDATE user SET nameChangedAt = ? WHERE id = ?")
      .bind(renamedAt, userId)
      .run();
    await expect(rename(headers, "Waiting Three")).resolves.toBeTruthy();
  });

  it("lets a player send their current name again during the cooldown", async () => {
    const { headers } = await signUp("drake fan");
    await rename(headers, "Drake Fan");
    await expect(rename(headers, "Drake Fan")).resolves.toBeTruthy();
  });

  it.each([
    ["sends their current name again", "Rude Name"],
    ["renames themselves", "Ruder Name"],
  ])("keeps the name staff gave while a player %s", async (_what, sent) => {
    const { userId, headers } = await signUp("Rude Name");
    const clean = `Clean ${sent.length}`;
    // Staff rename the player after the player's own rename is written, and
    // before better-auth writes the row.
    const { adapter } = await getAuth().$context;
    const update = adapter.update.bind(adapter);
    const written = vi.spyOn(adapter, "update").mockImplementationOnce(async (input) => {
      await env.DB.prepare("UPDATE user SET name = ?, nameKey = ? WHERE id = ?")
        .bind(clean, displayNameKey(clean), userId)
        .run();
      return update(input);
    });
    await rename(headers, sent);
    expect(written).toHaveBeenCalledOnce();
    written.mockRestore();

    const row = await env.DB.prepare("SELECT name, nameKey FROM user WHERE id = ?")
      .bind(userId)
      .first();
    expect(row).toEqual({ name: clean, nameKey: displayNameKey(clean) });
  });

  it("tells the loser of a race for a free name that it is taken", async () => {
    const [first, second] = [await signUp("Racer One"), await signUp("Racer Two")];
    const sent = await Promise.allSettled([
      rename(first.headers, "Racer Free"),
      rename(second.headers, "Racer Free"),
    ]);
    const lost = sent.filter((result) => result.status === "rejected");
    expect(lost.map((result) => String(result.reason))).toEqual([
      expect.stringContaining("That name is taken"),
    ]);
  });

  it("changes a name through no other endpoint", async () => {
    const { userId } = await signUp("Side Door");
    const { internalAdapter } = await getAuth().$context;
    await expect(internalAdapter.updateUser(userId, { name: "Side Window" })).rejects.toThrow(
      "Names cannot be changed here",
    );
  });
});
