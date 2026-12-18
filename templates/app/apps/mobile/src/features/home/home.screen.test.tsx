import { sampleItems } from "@app/shared";
import { render, screen } from "@testing-library/react-native";
import { HomeScreen } from "./home.screen";

test("shows the first sample item without any network call", async () => {
  const fetchSpy = jest.spyOn(globalThis, "fetch");
  await render(<HomeScreen />);
  expect(screen.getByText(sampleItems()[0].title)).toBeTruthy();
  expect(screen.getByText("3 items")).toBeTruthy();
  expect(fetchSpy).not.toHaveBeenCalled();
});
