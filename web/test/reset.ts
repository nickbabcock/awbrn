import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { D1Migration } from "cloudflare:test";
import { vi } from "vitest";

const testEnv = env as typeof env & { TEST_MIGRATIONS: D1Migration[] };

// The files share a runtime. Each starts with no stored rows and loads its own
// modules, so neither data nor a `vi.mock` passes from one file to the next.
vi.resetModules();
await reset();
await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
