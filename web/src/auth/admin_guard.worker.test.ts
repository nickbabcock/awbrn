/**
 * The admin plugin, against a real database and the real handler.
 *
 * Over HTTP, `/api/auth/admin/*` refuses staff as it refuses anyone: staff
 * act through server functions, which want a reason and write the log. Called
 * from the server, as those functions call it, the plugin acts only on users
 * the caller outranks, gives no role above the caller's, and refuses a call
 * whose target it cannot read.
 */

import { env } from "cloudflare:workers";
import { makeSignature } from "better-auth/crypto";
import { describe, expect, it } from "vitest";
import { adminTarget, grantedRole } from "./admin_guard.ts";
import { getAuth } from "./auth.server.ts";

interface SignedIn {
  userId: string;
  name: string;
  cookie: string;
  /** The session's raw token, as `revoke-user-session` names it. */
  token: string;
}

/**
 * A user with a role, signed in, as the session cookie a browser would send.
 *
 * Written directly rather than signed up, because none of this is about
 * passwords; auth.server.worker.test.ts signs up for real.
 */
async function signedIn(role: string): Promise<SignedIn> {
  const auth = await getAuth().$context;
  const id = crypto.randomUUID();
  const user = await auth.internalAdapter.createUser(
    { email: `staff-${id}@example.com`, name: `Guarded ${id.slice(0, 8)}` },
    { method: "test" },
  );
  await env.DB.prepare("UPDATE user SET role = ? WHERE id = ?").bind(role, user.id).run();
  const { token } = await auth.internalAdapter.createSession(user.id);
  const signed = `${token}.${await makeSignature(token, auth.secret)}`;
  return {
    userId: user.id,
    name: user.name,
    cookie: `${auth.authCookies.sessionToken.name}=${signed}`,
    token,
  };
}

async function readUser(
  userId: string,
): Promise<{ role: string | null; banned: number | null; name: string } | null> {
  return env.DB.prepare("SELECT role, banned, name FROM user WHERE id = ?").bind(userId).first();
}

async function sessionCount(userId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT count(*) AS n FROM session WHERE userId = ?")
    .bind(userId)
    .first<{ n: number }>();
  return row!.n;
}

/** A request from the site's own page, so the origin check passes. */
function fromSite(
  path: string,
  caller: SignedIn,
  init: { method: "GET" | "POST"; body?: unknown },
): Request {
  const origin = new URL(env.AUTH_URL).origin;
  const headers = new Headers({ cookie: caller.cookie, origin, referer: `${origin}/` });
  if (init.body !== undefined) headers.set("content-type", "application/json");
  return new Request(new URL(`/api/auth${path}`, origin), {
    method: init.method,
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

/** What the server functions pass: the caller's headers, no request. */
function asServer(caller: SignedIn): { headers: Headers } {
  return { headers: new Headers({ cookie: caller.cookie }) };
}

interface AdminApi {
  banUser(input: {
    body: { userId: string; banReason?: string };
    headers: Headers;
  }): Promise<unknown>;
  unbanUser(input: { body: { userId: string }; headers: Headers }): Promise<unknown>;
  setRole(input: {
    body: { userId: string; role: string | string[] };
    headers: Headers;
  }): Promise<unknown>;
  createUser(input: {
    body: { email: string; password: string; name: string; role?: string; data?: object };
    headers: Headers;
  }): Promise<unknown>;
  revokeUserSession(input: { body: { sessionToken: string }; headers: Headers }): Promise<unknown>;
  revokeUserSessions(input: { body: object; headers: Headers }): Promise<unknown>;
}

function adminApi(): AdminApi {
  return getAuth().api as unknown as AdminApi;
}

/**
 * Which check refused an `auth.api` call: the guard's own code, the plugin's
 * code, or "accepted" when nothing did.
 */
async function refusedBy(call: Promise<unknown>): Promise<string> {
  try {
    await call;
    return "accepted";
  } catch (error) {
    const body = (error as { body?: { code?: string } }).body;
    return body?.code === "ADMIN_GUARD" ? "guard" : `plugin:${body?.code ?? "?"}`;
  }
}

/** The status a refused `auth.api` call carries. */
async function refusal(call: Promise<unknown>): Promise<number | "accepted"> {
  try {
    await call;
    return "accepted";
  } catch (error) {
    return (error as { statusCode?: number }).statusCode ?? -1;
  }
}

describe("the admin endpoints over HTTP", () => {
  it("still serve the rest of the auth routes to the same caller", async () => {
    const admin = await signedIn("admin");
    const response = await getAuth().handler(fromSite("/get-session", admin, { method: "GET" }));
    expect(response.status).toBe(200);
    const body = await response.json<{ user: { id: string } }>();
    expect(body.user.id).toBe(admin.userId);
  });

  for (const role of ["admin", "moderator"]) {
    it(`refuse a ${role} and change nothing`, async () => {
      const caller = await signedIn(role);
      const player = await signedIn("user");
      const id = player.userId;

      const calls: [string, "GET" | "POST", unknown][] = [
        ["/admin/ban-user", "POST", { userId: id, banReason: "spam" }],
        ["/admin/unban-user", "POST", { userId: id }],
        ["/admin/set-role", "POST", { userId: id, role: "admin" }],
        ["/admin/list-users", "GET", undefined],
        [`/admin/get-user?id=${id}`, "GET", undefined],
        ["/admin/list-user-sessions", "POST", { userId: id }],
        ["/admin/revoke-user-sessions", "POST", { userId: id }],
        ["/admin/impersonate-user", "POST", { userId: id }],
        ["/admin/set-user-password", "POST", { userId: id, newPassword: "hunter2hunter2" }],
        ["/admin/update-user", "POST", { userId: id, data: { name: "Renamed" } }],
        ["/admin/remove-user", "POST", { userId: id }],
        [
          "/admin/create-user",
          "POST",
          {
            email: `made-${crypto.randomUUID()}@example.com`,
            password: "hunter2hunter2",
            name: "Made",
          },
        ],
        ["/admin/has-permission", "POST", { permissions: { user: ["ban"] } }],
      ];

      for (const [path, method, body] of calls) {
        const response = await getAuth().handler(fromSite(path, caller, { method, body }));
        expect({ path, status: response.status }).toEqual({ path, status: 403 });
        // Refused by the guard, not by the origin check passing for the wrong reason.
        expect(await response.text()).not.toContain("INVALID_ORIGIN");
      }

      expect(await readUser(id)).toEqual({ role: "user", banned: 0, name: player.name });
      expect(await sessionCount(id)).toBe(1);
    });
  }
});

describe("the admin plugin called from the server", () => {
  it("lets a moderator ban and unban a player", async () => {
    const moderator = await signedIn("moderator");
    const player = await signedIn("user");

    await adminApi().banUser({ body: { userId: player.userId }, ...asServer(moderator) });
    expect((await readUser(player.userId))?.banned).toBe(1);

    await adminApi().unbanUser({ body: { userId: player.userId }, ...asServer(moderator) });
    expect((await readUser(player.userId))?.banned).toBe(0);
  });

  it("keeps a moderator off other moderators and admins", async () => {
    const moderator = await signedIn("moderator");
    for (const role of ["moderator", "admin", "user,moderator"]) {
      const target = await signedIn(role);
      expect(
        await refusal(
          adminApi().banUser({ body: { userId: target.userId }, ...asServer(moderator) }),
        ),
      ).toBe(403);
      expect(
        await refusal(
          adminApi().unbanUser({ body: { userId: target.userId }, ...asServer(moderator) }),
        ),
      ).toBe(403);
      expect((await readUser(target.userId))?.banned).toBe(0);
      expect(await sessionCount(target.userId)).toBe(1);
    }
  });

  it("lets an admin ban a moderator but not another admin", async () => {
    const admin = await signedIn("admin");
    const moderator = await signedIn("moderator");
    const other = await signedIn("admin");

    await adminApi().banUser({ body: { userId: moderator.userId }, ...asServer(admin) });
    expect((await readUser(moderator.userId))?.banned).toBe(1);

    expect(
      await refusal(adminApi().banUser({ body: { userId: other.userId }, ...asServer(admin) })),
    ).toBe(403);
    expect((await readUser(other.userId))?.banned).toBe(0);
  });

  it("lets an admin give roles below them, and keeps their own and other admins' out of reach", async () => {
    const admin = await signedIn("admin");
    const player = await signedIn("user");
    const other = await signedIn("admin");

    await adminApi().setRole({
      body: { userId: player.userId, role: "moderator" },
      ...asServer(admin),
    });
    expect((await readUser(player.userId))?.role).toBe("moderator");

    expect(
      await refusal(
        adminApi().setRole({ body: { userId: other.userId, role: "user" }, ...asServer(admin) }),
      ),
    ).toBe(403);
    expect(
      await refusal(
        adminApi().setRole({ body: { userId: admin.userId, role: "user" }, ...asServer(admin) }),
      ),
    ).toBe(403);
    expect((await readUser(other.userId))?.role).toBe("admin");
    expect((await readUser(admin.userId))?.role).toBe("admin");
  });

  it("gives no role above the caller's, whichever field names it", async () => {
    const moderator = await signedIn("moderator");
    const player = await signedIn("user");
    const email = () => `made-${crypto.randomUUID()}@example.com`;
    const password = "hunter2hunter2";

    // The plugin would also refuse a moderator, with its own code; the guard
    // refuses first, and with its code, because the role is above them.
    expect(
      await refusedBy(
        adminApi().setRole({
          body: { userId: player.userId, role: "admin" },
          ...asServer(moderator),
        }),
      ),
    ).toBe("guard");
    expect(
      await refusedBy(
        adminApi().setRole({
          body: { userId: player.userId, role: ["user", "admin"] },
          ...asServer(moderator),
        }),
      ),
    ).toBe("guard");
    expect(
      await refusedBy(
        adminApi().createUser({
          body: { email: email(), password, name: "Made", role: "admin" },
          ...asServer(moderator),
        }),
      ),
    ).toBe("guard");
    expect(
      await refusedBy(
        adminApi().createUser({
          body: { email: email(), password, name: "Made", data: { role: "admin" } },
          ...asServer(moderator),
        }),
      ),
    ).toBe("guard");
    // At their own rank the guard lets it by, and the plugin's permission
    // check is what refuses.
    expect(
      await refusedBy(
        adminApi().setRole({
          body: { userId: player.userId, role: "moderator" },
          ...asServer(moderator),
        }),
      ),
    ).toMatch(/^plugin:/);
    expect((await readUser(player.userId))?.role).toBe("user");
  });

  it("checks the owner of a session named by its token", async () => {
    const admin = await signedIn("admin");
    const other = await signedIn("admin");
    const player = await signedIn("user");

    expect(
      await refusedBy(
        adminApi().revokeUserSession({ body: { sessionToken: other.token }, ...asServer(admin) }),
      ),
    ).toBe("guard");
    expect(await sessionCount(other.userId)).toBe(1);

    await adminApi().revokeUserSession({
      body: { sessionToken: player.token },
      ...asServer(admin),
    });
    expect(await sessionCount(player.userId)).toBe(0);
  });

  it("refuses a call that should name a user and names none it can read", async () => {
    const admin = await signedIn("admin");
    expect(await refusedBy(adminApi().revokeUserSessions({ body: {}, ...asServer(admin) }))).toBe(
      "guard",
    );
    expect(
      await refusedBy(
        adminApi().revokeUserSessions({ body: { userId: { id: "x" } }, ...asServer(admin) }),
      ),
    ).toBe("guard");
  });

  it("refuses an act on a user that comes with no caller at all", async () => {
    const player = await signedIn("user");
    expect(
      await refusedBy(
        adminApi().banUser({ body: { userId: player.userId }, headers: new Headers() }),
      ),
    ).toBe("guard");
    expect((await readUser(player.userId))?.banned).toBe(0);
  });
});

describe("adminTarget", () => {
  it("reads the user each endpoint names, coerced as the endpoints coerce it", () => {
    expect(adminTarget("/admin/ban-user", { userId: "u1" }, undefined)).toEqual({
      kind: "user",
      userId: "u1",
    });
    expect(adminTarget("/admin/ban-user", { userId: 42 }, undefined)).toEqual({
      kind: "user",
      userId: "42",
    });
    expect(adminTarget("/admin/get-user", undefined, { id: "u2" })).toEqual({
      kind: "user",
      userId: "u2",
    });
    expect(adminTarget("/admin/revoke-user-session", { sessionToken: "t" }, undefined)).toEqual({
      kind: "session",
      token: "t",
    });
    expect(adminTarget("/admin/list-users", undefined, {})).toEqual({ kind: "none" });
  });

  it("calls an endpoint it does not know, with no user named, unknown", () => {
    expect(adminTarget("/admin/some-new-endpoint", {}, undefined)).toEqual({ kind: "unknown" });
    expect(adminTarget("/admin/get-user", { userId: "u1" }, {})).toEqual({ kind: "unknown" });
  });
});

describe("grantedRole", () => {
  it("reads the role from each field an endpoint takes it from", () => {
    expect(grantedRole("/admin/set-role", { role: "moderator" })).toBe("moderator");
    expect(grantedRole("/admin/set-role", { role: ["user", "admin"] })).toBe("user,admin");
    expect(grantedRole("/admin/create-user", { data: { role: "admin" } })).toBe("admin");
    expect(grantedRole("/admin/update-user", { data: { role: "admin" } })).toBe("admin");
    expect(grantedRole("/admin/update-user", { data: { name: "x" } })).toBeUndefined();
    expect(grantedRole("/admin/ban-user", { role: "admin" })).toBeUndefined();
  });

  it("marks a role it cannot read", () => {
    expect(grantedRole("/admin/set-role", { role: 7 })).toBeNull();
  });
});
