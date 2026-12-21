import { fireEvent, render, screen } from "@testing-library/react-native";
import { DevLink } from "./dev-link";

const mockPush = jest.fn();
jest.mock("expo-router", () => ({ useRouter: () => ({ push: mockPush }) }));

beforeEach(() => mockPush.mockClear());

test("staging shows a Developer row that opens the developer screen", async () => {
  await render(<DevLink enabled />);
  fireEvent.press(screen.getByText("Developer"));
  expect(mockPush).toHaveBeenCalledWith("/dev");
});

test("production shows nothing", async () => {
  await render(<DevLink enabled={false} />);
  expect(screen.queryByText("Developer")).toBeNull();
});
