import { sampleItems } from "@app/shared";
import { render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { HomeScreen } from "./home.screen";

test("shows the first sample item without any network call", () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  render(<HomeScreen />);
  expect(screen.getByText(sampleItems()[0].title)).toBeTruthy();
  expect(screen.getByText("3 items")).toBeTruthy();
  expect(fetchSpy).not.toHaveBeenCalled();
});

test("shows the items it is given", () => {
  render(<HomeScreen items={[{ id: "x", title: "Only one" }]} />);
  expect(screen.getByText("Only one")).toBeTruthy();
  expect(screen.getByText("1 item")).toBeTruthy();
});
