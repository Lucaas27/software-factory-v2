import { expect, test } from "@playwright/test";

// phone-start
test("the front page points to the app", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.getByText(/App Store/)).toBeVisible();
});
// phone-end

test("home shows the first sample item", async ({ page }) => {
  await page.goto("/home");
  await expect(page.getByText("First sample item")).toBeVisible();
});
