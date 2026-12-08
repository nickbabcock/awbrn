# Deploying

The site is one Cloudflare Worker, `awbrn-web`, configured by `wrangler.jsonc`.
That file describes production. The dev server (`vite.config.ts`) and the
worker tests (`vitest.worker.config.ts`) set `AUTH_URL` to
`http://localhost:5173` themselves, and `.dev.vars` can override it locally.

Run every command below from `web/` with `pnpm exec wrangler ...`, signed in
with `wrangler login` or a `CLOUDFLARE_API_TOKEN`.

## Before the first deploy

1. **Domain.** In `wrangler.jsonc`, set `vars.AUTH_URL` to the site's
   `https://` address and uncomment `routes` with the same host. Until then the
   deployed build refuses to start auth, and `workers_dev: false` leaves the
   Worker unreachable.
2. **Secrets.**

   | Secret                                  | Required                          | How                                                                                                       |
   | --------------------------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------- |
   | `AUTH_SECRET`                           | yes (the deploy fails without it) | `openssl rand -base64 32 \| wrangler secret put AUTH_SECRET`                                              |
   | `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | no                                | A P-256 pair, base64url (for example `npx web-push generate-vapid-keys`), each with `wrangler secret put` |
   | `VAPID_SUBJECT`                         | no                                | `wrangler secret put VAPID_SUBJECT`, a `mailto:` or `https:` contact                                      |

   Without the VAPID trio the site runs, but sends no push notifications.
   Rotating `AUTH_SECRET` signs everyone out.

3. **Storage.** Create the D1 database and the R2 bucket. A deploy finds them by
   name; `wrangler.jsonc` pins no ids.

   ```sh
   wrangler d1 create awbrn-db
   wrangler r2 bucket create awbrn-content
   ```

## Every deploy

```sh
mise run build:web                                       # wasm, then pnpm run build
pnpm exec wrangler d1 migrations apply awbrn-db --remote # before the code that needs them
pnpm exec wrangler deploy                                # ships dist/ (the build's wrangler.json)
```

- **D1 migrations** live in `drizzle/global`. Apply them before deploying code
  that reads new columns, and keep each migration compatible with the code
  already running. Never edit a migration that has been applied.
- **Durable Object migrations** need no step. `exports` in `wrangler.jsonc`
  declares each class's SQLite storage. Each match and player object migrates
  its own tables (`drizzle/match`, `drizzle/player`) when it starts. Don't
  rename or remove an exported class: its objects and their data belong to
  that name.

## What a production build refuses

`checkAuthDeployment` (`src/auth/deployment.ts`) runs on the first request that
needs auth. In a production build it throws, failing sign-in and every page
(each one looks up the session), while:

- `AUTH_URL` is unset, not `https://`, local (`localhost`, `127.x`, `[::1]`),
  or the `.invalid` placeholder;
- `AUTH_SECRET` is unset, shorter than 32 characters, or the value in
  `.dev.vars.example`.

It also sends auth cookies only over HTTPS, with the `__Secure-` prefix.

After a deploy, check that auth started:

```sh
curl -si https://<domain>/api/auth/get-session   # expect 200 and `null`
wrangler tail                                     # a 500 logs "Auth is not configured for production"
```

## Rollback and backups

- **Code:** `wrangler rollback` returns to an earlier version. It doesn't undo
  D1 migrations, which is another reason to keep them compatible.
- **D1:** Time Travel restores the database to any minute in the last 30 days
  (7 on the Free plan): `wrangler d1 time-travel info awbrn-db`, then
  `wrangler d1 time-travel restore awbrn-db --timestamp=<RFC 3339>`. For a copy
  kept longer, `wrangler d1 export awbrn-db --remote --output=<file>.sql`.
- **R2 (`awbrn-content`, maps and replays):** there is no versioning. Back it
  up through the bucket's S3 API (for example with `rclone`) on a schedule.
- **Durable Objects:** each object's SQLite has point-in-time recovery for 30
  days, but only from code inside that object
  (`ctx.storage.getBookmarkForTime`, `onNextSessionRestoreBookmark`). Nothing
  here calls it yet.
