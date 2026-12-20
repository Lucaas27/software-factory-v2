import { expect, test } from "vitest";
import { downloadButtons } from "./landing.logic";

test("says coming soon while the app is not in a store", () => {
  expect(downloadButtons({ appStore: null })).toEqual([
    { store: "App Store", text: "Coming soon on the App Store", href: null },
  ]);
});

test("links to the store page once there is one", () => {
  expect(downloadButtons({ appStore: "https://apps.apple.com/app/id123456789" })).toEqual([
    { store: "App Store", text: "Download on the App Store", href: "https://apps.apple.com/app/id123456789" },
  ]);
});

test("never links to anything but an https address", () => {
  for (const href of ["javascript:alert(1)", "http://apps.apple.com/app/id1", "//evil.example", "not a link", ""]) {
    expect(downloadButtons({ appStore: href })[0]?.href).toBeNull();
  }
});
