import { expect, test } from "@playwright/test";

test("home shows the first sample item", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText("First sample item")).toBeVisible();
});
