import { expect, test } from "vitest";
import { parseArguments } from "../scripts/screenshot.mjs";

test("the old form still works: an address or folder, a file, and an optional size, sharp first", () => {
  expect(parseArguments(["https://example.test/", "out.png"])).toEqual({
    source: "https://example.test/",
    web: true,
    file: "out.png",
    width: 390,
    height: 844,
    scales: [2, 1],
  });
  expect(parseArguments(["dist", "out.png", "375", "667"])).toMatchObject({
    source: "dist",
    web: false,
    width: 375,
    height: 667,
    scales: [2, 1],
  });
});

test("one page of a design can be shot at a chosen size at 1x", () => {
  expect(parseArguments(["design/home.html", "design/shots/home.png", "--size", "375x667", "--scale", "1"])).toEqual({
    source: "design/home.html",
    web: false,
    file: "design/shots/home.png",
    width: 375,
    height: 667,
    scales: [1],
  });
});

test("other schemes and bad sizes are refused", () => {
  for (const source of ["file:///etc/passwd", "data:text/html,<p>x</p>", "javascript:alert(1)", "FTP://x/"]) {
    expect(() => parseArguments([source, "out.png"])).toThrow("http(s) address or a local file");
  }
  expect(() => parseArguments(["page.html", "out.png", "--size", "big"])).toThrow("WIDTHxHEIGHT");
  expect(() => parseArguments(["page.html", "out.png", "--scale", "4"])).toThrow("--scale is 1, 2 or 3");
  expect(() => parseArguments(["page.html", "out.png", "--size"])).toThrow("needs a value");
  expect(() => parseArguments(["page.html"])).toThrow("Usage");
  expect(() => parseArguments(["page.html", "out.png", "1", "2", "3"])).toThrow("Usage");
});
