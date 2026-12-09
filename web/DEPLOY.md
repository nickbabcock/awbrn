# Deploying

The site is one Cloudflare Worker, `awbrn-web`, configured by `wrangler.jsonc`.
That file describes production. The dev server (`vite.config.ts`) and the
worker tests (`vitest.worker.config.ts`) set `AUTH_URL` to
`http://localhost:5173` themselves, and `.dev.vars` can override it locally.

Run every command below from `web/`, signed in with `pnpm exec wrangler login`
or a `CLOUDFLARE_API_TOKEN`.

## Before the first deploy

1. **Domain.** In `wrangler.jsonc`, set `vars.AUTH_URL` to the site's
   `https://` address and uncomment `routes` with the same host. Until then the
   deployed build refuses to start auth, and `workers_dev: false` leaves the
   Worker unreachable. Auth trusts only that one origin: a second hostname (a
   `www` alias, say) can't sign in, so redirect it to the first.
2. **Secrets.**

   | Secret                                  | Required                          | How                                                                                                                 |
   | --------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
   | `AUTH_SECRET`                           | yes (the deploy fails without it) | `openssl rand -base64 32 \| pnpm exec wrangler secret put AUTH_SECRET`                                              |
   | `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | no                                | A P-256 pair, base64url (for example `npx web-push generate-vapid-keys`), each with `pnpm exec wrangler secret put` |
   | `VAPID_SUBJECT`                         | no                                | `pnpm exec wrangler secret put VAPID_SUBJECT`, a `mailto:` or `https:` contact                                      |

   Without the VAPID trio the site runs, but sends no push notifications.
   Rotating `AUTH_SECRET` signs everyone out.

3. **Storage.** Create the D1 database and the R2 bucket. A deploy finds them by
   name; `wrangler.jsonc` pins no ids, so don't let wrangler add them.

   ```sh
   pnpm exec wrangler d1 create awbrn-db --update-config=false
   pnpm exec wrangler r2 bucket create awbrn-content --update-config=false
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

The reasons go to the log. The thrown error, which a failed page shows, only
points there. A deployed build also sends auth cookies only over HTTPS, with
the `__Secure-` prefix.

After a deploy, check that auth started:

```sh
curl -si https://<domain>/api/auth/get-session   # expect 200 and `null`
pnpm exec wrangler tail                           # a failure logs "Auth is not configured for production" and why
```

## Trying a production build locally

`mise run build:web`, then `mise run preview:web` (or `pnpm run preview`) serves
the build with `wrangler dev` at `http://localhost:4173`, with the local D1 and
`.dev.vars`' `AUTH_SECRET`. It passes `AUTH_LOCAL_PREVIEW=true`, which lets a
production build sign in at a loopback `AUTH_URL` over plain http. The flag is
refused with any other address and the secret is checked as in production.
Never set it in `wrangler.jsonc` or on a deployed Worker. `vite preview` can't
change `AUTH_URL`, so it would fail every page. Open the preview at
`http://localhost:4173`, not `127.0.0.1`: auth trusts only that exact origin.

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
