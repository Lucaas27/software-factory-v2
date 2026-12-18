import { render, screen } from "@testing-library/react-native";
import DevRoute from "../../app/dev";

jest.mock("expo-router", () => ({
  Redirect: ({ href }: { href: string }) => {
    const { Text } = require("react-native");
    return <Text>redirect:{href}</Text>;
  },
  useRouter: () => ({ push: jest.fn() }),
}));

const mockEnabled = jest.fn();
jest.mock("./dev-enabled", () => ({ devEnabled: () => mockEnabled() }));

test("renders the developer screen when dev is enabled", async () => {
  mockEnabled.mockReturnValue(true);
  await render(<DevRoute />);
  expect(screen.getByText("Developer")).toBeTruthy();
});

test("redirects home when dev is disabled", async () => {
  mockEnabled.mockReturnValue(false);
  await render(<DevRoute />);
  expect(screen.getByText("redirect:/")).toBeTruthy();
});
