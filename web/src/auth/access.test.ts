import { describe, expect, it } from "vitest";
import {
  DEFAULT_ROLE,
  isRoleName,
  mayGrant,
  outranks,
  ROLE_NAMES,
  roleAllows,
  roleRank,
} from "./access.ts";

describe("roleAllows", () => {
  it("gives a player what every signed-in player holds", () => {
    expect(roleAllows("user", { map: ["import"] })).toBe(true);
    expect(roleAllows("user", { map: ["tag"] })).toBe(true);
    // Every signed-in player draws maps; whose map they may write over is
    // decided by `mapEditGrant`, not by the role.
    expect(roleAllows("user", { map: ["write"] })).toBe(true);
  });

  it("keeps curation and abuse tools away from a player", () => {
    expect(roleAllows("user", { map: ["rank"] })).toBe(false);
    expect(roleAllows("user", { map: ["edit-any"] })).toBe(false);
    expect(roleAllows("user", { match: ["void"] })).toBe(false);
    expect(roleAllows("user", { user: ["ban"] })).toBe(false);
    expect(roleAllows("user", { moderation: ["read-log"] })).toBe(false);
  });

  it("reads an empty column as the default role", () => {
    expect(roleAllows(null, { map: ["import"] })).toBe(
      roleAllows(DEFAULT_ROLE, { map: ["import"] }),
    );
    expect(roleAllows(undefined, { map: ["rank"] })).toBe(false);
  });

  it("gives a moderator curation and the abuse tools", () => {
    expect(roleAllows("moderator", { map: ["rank"] })).toBe(true);
    expect(roleAllows("moderator", { map: ["edit-any"] })).toBe(true);
    expect(roleAllows("moderator", { match: ["void", "view-any"] })).toBe(true);
    expect(roleAllows("moderator", { user: ["ban"] })).toBe(true);
    expect(roleAllows("moderator", { moderation: ["read-log"] })).toBe(true);
  });

  it("keeps emails, IPs and session tokens away from a moderator", () => {
    expect(roleAllows("moderator", { user: ["list"] })).toBe(false);
    expect(roleAllows("moderator", { user: ["get"] })).toBe(false);
    expect(roleAllows("moderator", { session: ["list"] })).toBe(false);
    expect(roleAllows("moderator", { session: ["revoke"] })).toBe(false);
  });

  it("stops a moderator short of the rest of the admin plugin", () => {
    expect(roleAllows("moderator", { user: ["set-role"] })).toBe(false);
    expect(roleAllows("moderator", { user: ["impersonate"] })).toBe(false);
    expect(roleAllows("moderator", { user: ["delete"] })).toBe(false);
  });

  it("gives an admin everything a moderator holds and more", () => {
    expect(roleAllows("admin", { map: ["rank"] })).toBe(true);
    expect(roleAllows("admin", { match: ["void"] })).toBe(true);
    expect(roleAllows("admin", { user: ["set-role"] })).toBe(true);
    expect(roleAllows("admin", { moderation: ["read-log"] })).toBe(true);
  });

  it("wants every action in the set, not one of them", () => {
    expect(roleAllows("user", { map: ["import", "rank"] })).toBe(false);
    expect(roleAllows("moderator", { map: ["import", "rank"] })).toBe(true);
  });

  it("adds the roles in a column that holds more than one", () => {
    expect(roleAllows("user,moderator", { map: ["rank"] })).toBe(true);
    expect(roleAllows("moderator, user", { user: ["ban"] })).toBe(true);
  });

  it("refuses a role that is not in the vocabulary", () => {
    expect(roleAllows("owner", { map: ["import"] })).toBe(false);
    expect(roleAllows("", { map: ["import"] })).toBe(false);
  });
});

describe("isRoleName", () => {
  it("takes every name the vocabulary holds and nothing else", () => {
    for (const name of ROLE_NAMES) expect(isRoleName(name)).toBe(true);
    expect(isRoleName("root")).toBe(false);
  });
});

describe("outranks", () => {
  it("puts a moderator over players and an admin over moderators", () => {
    expect(outranks("moderator", "user")).toBe(true);
    expect(outranks("moderator", null)).toBe(true);
    expect(outranks("admin", "moderator")).toBe(true);
    expect(outranks("admin", "user")).toBe(true);
  });

  it("puts nobody over their own rank or above it", () => {
    for (const role of ROLE_NAMES) expect(outranks(role, role)).toBe(false);
    expect(outranks("moderator", "admin")).toBe(false);
    expect(outranks("user", "user")).toBe(false);
    expect(outranks("user", "moderator")).toBe(false);
  });

  it("ranks a column that holds more than one role by the highest", () => {
    expect(roleRank("user,moderator")).toBe(roleRank("moderator"));
    expect(roleRank("moderator, admin")).toBe(roleRank("admin"));
    expect(outranks("moderator", "user,moderator")).toBe(false);
    expect(outranks("user, admin", "moderator")).toBe(true);
  });

  it("ranks a role outside the vocabulary with players", () => {
    expect(roleRank("owner")).toBe(roleRank("user"));
    expect(roleRank("")).toBe(roleRank("user"));
    expect(outranks("owner", "user")).toBe(false);
    expect(outranks("moderator", "owner")).toBe(true);
  });
});

describe("mayGrant", () => {
  it("lets a role hand out roles at or below its own", () => {
    expect(mayGrant("admin", "admin")).toBe(true);
    expect(mayGrant("admin", "moderator")).toBe(true);
    expect(mayGrant("moderator", "moderator")).toBe(true);
    expect(mayGrant("moderator", "user")).toBe(true);
  });

  it("never lets a role hand out one above it, alone or in a list", () => {
    expect(mayGrant("moderator", "admin")).toBe(false);
    expect(mayGrant("user", "moderator")).toBe(false);
    expect(mayGrant("moderator", "user,admin")).toBe(false);
  });
});
