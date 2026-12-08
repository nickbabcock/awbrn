# Staff operations by hand

Staff act through the site's server functions (`web/src/moderation/`), which
check rank, want a reason and write the moderation log. The admin plugin's
own endpoints, `/api/auth/admin/*`, are closed to the network.

That leaves some acts with no path in the app. They are done against the
production database with `wrangler d1 execute`:

- acting on an admin: demoting, banning, unbanning, or signing them out. Nobody
  in the app outranks an admin, on purpose, so a stolen staff account cannot
  lock the rest of the staff out;
- undoing a promotion to admin;
- resetting a password (there is no email reset flow);
- any ban, unban or role change until a moderation screen calls the server
  functions.

Run every command from `web/`. Write the SQL into a file with a quoted
heredoc and hand wrangler the file, so nothing in a reason or a name is read
by the shell (`` ` ``, `$`, `"` and `\` reach SQLite untouched):

```sh
SQL_FILE=$(mktemp) && cat > "$SQL_FILE" <<'SQL'
<the statements from a section below>
SQL
pnpm exec wrangler d1 execute awbrn-db --remote --file "$SQL_FILE"; rm -f "$SQL_FILE"
```

Keep the `'SQL'` quotes on the heredoc: without them the shell expands what
is inside. Replace every `<...>`, and double any `'` inside a quoted SQL
value. Times are Unix seconds. A role column holds a comma separated list,
or NULL for a player.

Check what wrangler reports. An `UPDATE` or `DELETE` that names the wrong id
matches nothing and still succeeds, with no rows written.

## Find the user

```sql
SELECT id, name, role, banned, banReason, banExpires FROM user WHERE name = '<display name>';
```

Find your own id the same way, for the log entries below.

## Sign a user out everywhere

```sql
DELETE FROM session WHERE userId = '<user id>';
```

Server writes stop at once after a role change or a ban without this, because
they read the role and the ban from the database. But a signed-in browser
keeps a cached copy of its session for up to five minutes, and its sessions
stay valid until they expire. So delete the sessions after every demotion,
ban and password reset.

## Demote an admin, or undo a promotion

```sql
UPDATE user SET role = 'user', updatedAt = unixepoch() WHERE id = '<user id>';
DELETE FROM session WHERE userId = '<user id>';
INSERT INTO moderation_actions (id, actorUserId, action, subjectType, subjectId, reason, details, createdAt)
VALUES (lower(hex(randomblob(8))), '<your user id>', 'user.set-role', 'user', '<user id>', '<why>',
        json_object('role', 'user', 'via', 'd1'), unixepoch());
```

Use `'moderator'` instead of `'user'` to step an admin down one rank.

## Ban a user

```sql
UPDATE user SET banned = 1, banReason = '<what the user is told>', banExpires = NULL,
       updatedAt = unixepoch() WHERE id = '<user id>';
DELETE FROM session WHERE userId = '<user id>';
INSERT INTO moderation_actions (id, actorUserId, action, subjectType, subjectId, reason, details, createdAt)
VALUES (lower(hex(randomblob(8))), '<your user id>', 'user.ban', 'user', '<user id>', '<why>',
        json_object('publicReason', '<what the user is told>', 'expiresInSeconds', NULL, 'via', 'd1'),
        unixepoch());
```

For a ban that ends, set `banExpires = unixepoch() + <seconds>` and log the
same number as `expiresInSeconds`.

This covers the database only. Whatever else the app's ban does when it
runs (closing a player's open sockets, dropping their ranked seeks) does not
happen here, so prefer the moderation screen for anyone who is not an admin.

## Unban a user

```sql
UPDATE user SET banned = 0, banReason = NULL, banExpires = NULL, updatedAt = unixepoch()
WHERE id = '<user id>';
INSERT INTO moderation_actions (id, actorUserId, action, subjectType, subjectId, reason, details, createdAt)
VALUES (lower(hex(randomblob(8))), '<your user id>', 'user.unban', 'user', '<user id>', '<why>',
        json_object('via', 'd1'), unixepoch());
```

## Reset a password

The password is stored as better-auth's scrypt hash, so it is hashed on your
machine first, with the same function the site uses. Run this from `web/`. It
reads the new password without echoing it, so it stays out of your shell
history:

```sh
read -rs PASSWORD && printf '%s' "$PASSWORD" | node --input-type=module -e '
import { hashPassword } from "better-auth/crypto";
let password = "";
for await (const chunk of process.stdin) password += chunk;
console.log(await hashPassword(password));'; unset PASSWORD
```

First make sure the user has a password to replace. This should print one
row; with none, the reset below would change nothing:

```sql
SELECT id FROM account WHERE userId = '<user id>' AND providerId = 'credential';
```

Then put the printed hash in place and sign the user out, and check that
wrangler reports a row written:

```sql
UPDATE account SET password = '<hash>', updatedAt = unixepoch()
WHERE userId = '<user id>' AND providerId = 'credential';
DELETE FROM session WHERE userId = '<user id>';
```

Passwords must be 8 to 128 characters, as at sign-up. The moderation log has
no action for a password reset, so write down who asked, and why, somewhere
the staff keep.

## Deleting an account

There is no safe way to do this yet. Matches, standings and the moderation
log refer to the user row, and some of those references refuse a delete. Do
not delete `user` rows by hand; ban the user instead.
