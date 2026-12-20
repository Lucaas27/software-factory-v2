import { expect, test } from "vitest";
import { downloadButtons, storeLinkFromLookup } from "./landing.logic";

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

const live = (url: unknown) => ({ resultCount: 1, results: [{ trackViewUrl: url }] });

test("takes the store page from Apple's answer when the app is live", () => {
  const url = "https://apps.apple.com/us/app/sample/id123456789?uo=4";
  expect(storeLinkFromLookup(live(url))).toBe(url);
});

test("finds no link while Apple knows no such app, or when the answer is not what was asked for", () => {
  expect(storeLinkFromLookup({ resultCount: 0, results: [] })).toBeNull();
  expect(storeLinkFromLookup(null)).toBeNull();
  expect(storeLinkFromLookup("nope")).toBeNull();
  expect(storeLinkFromLookup({ resultCount: 1, results: [{}] })).toBeNull();
});

test("only links to a page on apps.apple.com over https", () => {
  for (const url of [
    "http://apps.apple.com/app/id1",
    "https://evil.example/app/id1",
    "https://apps.apple.com.evil.example/app/id1",
    "javascript:alert(1)",
    42,
  ]) {
    expect(storeLinkFromLookup(live(url))).toBeNull();
  }
});
