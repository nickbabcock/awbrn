import { expect, test as base } from "@playwright/test";

/** A page that fails its test when it logs or throws an error. */
const test = base.extend({
  page: async ({ page }, run) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    await run(page);
    expect(errors).toEqual([]);
  },
});

for (const path of ["/about", "/auth", "/maps", "/matches", "/matches/new", "/planner"]) {
  test(`${path} opens`, async ({ page }) => {
    const response = await page.goto(path, { waitUntil: "networkidle" });
    expect(response?.status()).toBe(200);
  });
}

test("the landing page opens its match", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Pause" })).toBeVisible();
});

test("a replay opens and steps", async ({ page }) => {
  // The map and the players' names come from AWBW.
  await page.route("**/api/awbw/map/162795*", (route) =>
    route.fulfill({ path: "../assets/maps/162795.json" }),
  );
  await page.route("**/api/awbw/user/*", (route) => route.fulfill({ json: {} }));
  await page.goto("/replay", { waitUntil: "networkidle" });
  await page.locator("input[type=file]").setInputFiles("../assets/replays/1362397.zip");

  const moment = page.getByRole("slider", { name: "Moment of the match" });
  await expect(moment).toHaveValue("0");
  const board = page.getByRole("application", { name: "Game board" });
  await expect(page.locator("[aria-busy=true]")).toHaveCount(0);
  const opening = await board.screenshot();
  await page.getByRole("button", { name: "Go to the end" }).click();
  await expect(moment).toHaveValue((await moment.getAttribute("max"))!);
  // A board that never draws looks the same at both ends of the match.
  await expect.poll(async () => (await board.screenshot()).equals(opening)).toBe(false);
});

test("a new player signs up and stays signed in", async ({ page }) => {
  const name = `t${Date.now().toString(36)}`;
  await page.goto("/auth?mode=register", { waitUntil: "networkidle" });
  await page.getByLabel("Name").fill(name);
  await page.getByLabel("Email").fill(`${name}@example.com`);
  await page.getByLabel("Password").fill("a-long-password");
  await page.locator("form").getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("banner").getByText(name)).toBeVisible();

  await page.goto("/my/matches", { waitUntil: "networkidle" });
  await expect(page).toHaveURL("/my/matches");
});
