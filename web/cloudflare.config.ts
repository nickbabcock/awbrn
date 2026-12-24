import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// TODO(owner): the site's public https:// address, the same host as the
// domain below. A production build refuses to start auth on this placeholder.
const SITE_URL = "https://replace-me.invalid";

// Where the modes that never deploy sign in. Vite sets "development", Vitest
// "test" and `pnpm run preview` "local-preview". A dev server on another port
// takes its address from AUTH_URL in the shell.
const LOCAL_URLS: Record<string, string | undefined> = {
  development: process.env.AUTH_URL ?? "http://localhost:5173",
  test: "http://localhost:5173",
  "local-preview": "http://localhost:4173",
};

// cf finds a local database only by an id. package.json's db:migrate has it too.
const LOCAL_DB_ID = "95989cc7-1264-48ae-af48-46608f5553fb";

const sqlite = exports.durableObject({ storage: "sqlite" });

/** A value .github/workflows/preview.yml gives a pull request's preview. */
function previewValue(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`A preview build needs ${name}.`);
  return value;
}

export default defineConfig(({ mode = "production", isPreview }) => {
  // The mode fills the site with seeded accounts (src/server.ts), and only
  // isPreview keeps `cf deploy` from shipping the build.
  if (isPreview !== (mode === "preview")) {
    throw new Error("Previews, and nothing else, are built with --mode preview.");
  }

  // Counts are shared across the account by namespace, so previews have others.
  const rateLimit = (namespace: string, limit: number, period: 10 | 60) =>
    bindings.rateLimit({
      namespace: isPreview ? `9${namespace}` : namespace,
      simple: { limit, period },
    });

  return {
    worker: {
      // Every build goes to the folder that `cf deploy --prebuilt` ships, so a
      // local one has a name of its own and can never replace the site. Previews
      // hang off a Worker of their own, which itself is never deployed.
      name: LOCAL_URLS[mode] ? "awbrn-web-local" : isPreview ? "awbrn-preview" : "awbrn-web",
      compatibilityDate: "2026-08-25",
      entrypoint,
      // Reached through `exports` from cloudflare:workers. A named binding would
      // give a preview the deployed Worker's objects rather than its own.
      exports: {
        MatchDurableObject: sqlite,
        AwbwGatewayDurableObject: sqlite,
        MatchmakerDurableObject: sqlite,
        PlayerDurableObject: sqlite,
        RatingsDurableObject: sqlite,
      },
      // Only the site's own domain serves it. A workers.dev address, or a preview
      // URL for each uploaded version, would serve a copy against production's
      // data, where sign-in fails its origin check and the edge cache does nothing.
      workersDev: false,
      previewUrls: false,
      // TODO(owner): the site's custom domain, once chosen. Until then a deploy
      // uploads the Worker but nothing routes to it.
      // domains: ["<domain>"],
      //
      // An AI turn can compute for about 10 seconds, and one wake of a match
      // may play several. The default limit of 30 seconds could stop the object in
      // the middle, so this is the most that Cloudflare allows. The turn_work
      // values in crates/awbrn-ai/src/planner/mod.rs are what bound one turn.
      limits: { cpuMs: 300_000 },
      // Unsampled, since sampling drops errors too. Query strings can carry invite
      // slugs and auth tokens. Traces stay off: a fetch span records the full URL,
      // and a push endpoint's path is a secret.
      observability: {
        enabled: true,
        headSamplingRate: 1,
        redactQueryString: true,
        // Alerts are automations on these, set up in the dashboard.
        issues: { enabled: true },
        logs: { invocationLogs: true },
        traces: { enabled: false },
      },
      // Deletes expired sessions and verification tokens (src/server.ts). cf
      // refuses to deploy a preview that has triggers.
      triggers: isPreview ? [] : [triggers.scheduled({ schedule: "23 4 * * *" })],
      env: {
        AUTH_URL: bindings.text(
          LOCAL_URLS[mode] ?? (isPreview ? previewValue("PREVIEW_URL") : SITE_URL),
        ),
        AUTH_LOCAL_PREVIEW: mode === "local-preview" && bindings.text("true"),
        // Signs sessions: `openssl rand -base64 32 | cf workers secrets update
        // AUTH_SECRET --worker awbrn-web --type secret_text`. A production build
        // refuses one shorter than 32 characters or the one in .dev.vars.example.
        //
        // Optional, so not listed: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and
        // VAPID_SUBJECT. The pair signs push notifications, and the subject is how
        // a push service reaches whoever sent them. Without them the site still
        // runs and only the notifications to a player with no tab open are given
        // up.
        AUTH_SECRET: bindings.secret(),
        // The renderer that draws a map screenshot reads the sprite atlases through
        // this binding, so it reads the same files the browser is served.
        ASSETS: bindings.assets(),
        // A deploy finds or creates both by name. Migrating the deployed database
        // takes its id: `cf d1 list`, then `cf d1 migrations apply <id> --dir
        // drizzle/global`. A preview deploy creates neither, and drops a database
        // binding with no id. Previews can share a bucket: its keys are content
        // hashes and random match ids.
        DB: bindings.d1(
          isPreview
            ? { id: previewValue("PREVIEW_DB_ID") }
            : { name: "awbrn-db", id: LOCAL_URLS[mode] && LOCAL_DB_ID },
        ),
        CONTENT: bindings.r2({ name: isPreview ? "awbrn-content-preview" : "awbrn-content" }),

        CREATE_MATCH_RATE_LIMITER: rateLimit("73184201", 5, 60),
        IMPORT_MAP_RATE_LIMITER: rateLimit("73184202", 2, 60),
        LOBBY_WRITE_RATE_LIMITER: rateLimit("73184203", 30, 10),
        AWBW_ACTOR_RATE_LIMITER: rateLimit("73184204", 20, 60),
        WS_UPGRADE_RATE_LIMITER: rateLimit("73184206", 10, 10),
        PUSH_SUBSCRIBE_RATE_LIMITER: rateLimit("73184207", 10, 60),
        // src/auth/auth_rate_limit.server.ts says what each auth limiter counts.
        AUTH_SIGN_IN_RATE_LIMITER: rateLimit("73184301", 10, 60),
        AUTH_ACCOUNT_RATE_LIMITER: rateLimit("73184302", 15, 60),
        AUTH_ACCOUNT_NETWORK_RATE_LIMITER: rateLimit("73184305", 5, 60),
        AUTH_SIGN_UP_RATE_LIMITER: rateLimit("73184303", 5, 60),
        AUTH_SENSITIVE_RATE_LIMITER: rateLimit("73184304", 5, 60),
      },
    },
  };
});
