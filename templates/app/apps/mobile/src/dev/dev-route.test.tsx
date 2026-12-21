import { render, screen } from "@testing-library/react-native";
import DevRoute from "../../app/dev";

jest.mock("expo-router", () => ({
  Redirect: ({ href }: { href: string }) => {
    const { Text } = require("react-native");
    return <Text>redirect:{href}</Text>;
  },
  useRouter: () => ({ push: jest.fn() }),
}));

jest.mock("expo-updates", () => ({
  isEnabled: true,
  isEmbeddedLaunch: false,
  updateId: "5e93250a-3dc2-4ed0-b893-32d26cf6b393",
  createdAt: null,
  channel: "staging",
  runtimeVersion: null,
}));

const mockEnabled = jest.fn();
jest.mock("./dev-enabled", () => ({ devEnabled: () => mockEnabled() }));

test("renders the developer screen when dev is enabled", async () => {
  mockEnabled.mockReturnValue(true);
  await render(<DevRoute />);
  expect(screen.getByText("Developer")).toBeTruthy();
});

test("the developer screen shows which update is running and offers the latest", async () => {
  mockEnabled.mockReturnValue(true);
  await render(<DevRoute />);
  expect(screen.getByText("Running: update 5e93250a")).toBeTruthy();
  expect(screen.getByText("Channel: staging")).toBeTruthy();
  expect(screen.getByText("Get latest update")).toBeTruthy();
});

test("redirects home when dev is disabled", async () => {
  mockEnabled.mockReturnValue(false);
  await render(<DevRoute />);
  expect(screen.getByText("redirect:/")).toBeTruthy();
});
