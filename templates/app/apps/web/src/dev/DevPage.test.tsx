import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import DevPage, { devPageEnabled } from "./DevPage";

test("the page module reports itself disabled in production and when the mode is unset", () => {
  expect(devPageEnabled("production")).toBe(false);
  expect(devPageEnabled(undefined)).toBe(false);
});

test("the page renders nothing when disabled", () => {
  const { container } = render(<DevPage mode="production" />);
  expect(container.innerHTML).toBe("");
});

test("jump-to-state shows the home screen with fake data", () => {
  render(<DevPage mode="staging" />);
  fireEvent.click(screen.getByText("Home: few"));
  expect(screen.getByText("Fake item 1")).toBeTruthy();
  expect(screen.getByText("3 items")).toBeTruthy();
  fireEvent.click(screen.getByText("Home: empty"));
  expect(screen.getByText("No items")).toBeTruthy();
});
