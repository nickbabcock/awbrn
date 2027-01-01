# AWBRN

[mise](https://mise.jdx.dev/) required to setup dev environment.

```cmd
git submodule init
git submodule update
mise run assets
mise run desktop
```

The texture sheets under `assets/textures` are built, not checked in: run
`mise run assets` again after pulling changes to `crates/xtask-assets`. A sheet
missing from an older build fails the web build and draws nothing on desktop.

Drop replay onto window (eg: `assets/replays`)

## Deploying

Run these from `web`, signed in with `pnpm exec cf auth login`. The Cloudflare
account needs Workers Paid, R2 and the zone of the site's domain.
`pnpm exec cf d1 list` shows the database's ID.

The first deploy, once:

```sh
# 1. Create the database, and its tables. A deploy finds it by its name.
pnpm exec cf d1 create --name awbrn-db
pnpm exec cf d1 migrations apply <database-id> --dir drizzle/global

# 2. Deploy with the secret that signs sessions. The Worker does not exist yet, so
# the secret has to come with it. Later deploys keep it.
mise run assets
mise run build:web
secrets=$(mktemp)
echo "AUTH_SECRET=$(openssl rand -base64 32)" > "$secrets"
pnpm exec cf deploy --prebuilt --secrets-file "$secrets"
rm "$secrets"

# 3. Sign up on the site, make that account the first admin, then sign out and in
# again: a session remembers its old role for five minutes.
pnpm exec cf d1 query <database-id> \
  --sql "UPDATE user SET role = 'admin' WHERE email = '<your email, in lowercase>' RETURNING role"
```

Then, on the site:

4. Import some maps by AWBW ID, at most two a minute. Development starts with
   61748, 67073, 73021, 96502, 108806, 146471, 162795 and 168602.
5. Rank a few two-player maps. Home offers a match against the CPU on those.
6. Play a match against the Hard AI on a large map while you play another match.
   In the Worker's logs, each AI turn is an alarm with its CPU time. Check that
   the other match does not wait for it.

The site cannot send mail yet, so nobody can reset a password or verify an
address. Ranked stays closed: it needs a verified address, and a season, which
only development creates.

Later deploys migrate first, then deploy:

```sh
pnpm exec cf d1 migrations apply <database-id> --dir drizzle/global
mise run assets
mise run build:web
pnpm exec cf deploy --prebuilt
```
