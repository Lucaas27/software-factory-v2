import { render } from "@testing-library/react-native";

const mockReport = jest.fn();
const mockInstall = jest.fn();
jest.mock("./report", () => ({
  reportError: (...args: unknown[]) => mockReport(...args),
  installErrorReporting: (...args: unknown[]) => mockInstall(...args),
}));
jest.mock("expo-router", () => ({
  Stack: () => null,
  ErrorBoundary: () => null,
}));
jest.mock("expo-updates", () => ({ updateId: "u-1" }));

// The layout reads the address when it loads, so each test loads a fresh copy. React itself must stay the
// one the renderer uses, so it is handed back to every fresh copy.
const realReact = require("react");

function load(apiUrl: string | undefined) {
  if (apiUrl === undefined) delete process.env.EXPO_PUBLIC_API_URL;
  else process.env.EXPO_PUBLIC_API_URL = apiUrl;
  jest.doMock("react", () => realReact);
  let mod: typeof import("../../app/_layout") | undefined;
  jest.isolateModules(() => {
    mod = require("../../app/_layout");
  });
  return mod as typeof import("../../app/_layout");
}

beforeEach(() => {
  mockReport.mockClear();
  mockInstall.mockClear();
});

test("with an API address, installs the handler and reports a screen error once", async () => {
  const { ErrorBoundary } = load("https://api.example.com");
  expect(mockInstall).toHaveBeenCalledWith(
    expect.objectContaining({ apiUrl: "https://api.example.com", updateId: "u-1" }),
  );
  const error = new Error("screen broke");
  const retry = jest.fn(async () => {});
  const view = await render(<ErrorBoundary error={error} retry={retry} />);
  await view.rerender(<ErrorBoundary error={error} retry={retry} />);
  expect(mockReport).toHaveBeenCalledTimes(1);
  expect(mockReport.mock.calls[0]?.[0]).toBe(error);
});

test("without an API address, nothing is installed or reported", async () => {
  const { ErrorBoundary } = load(undefined);
  expect(mockInstall).not.toHaveBeenCalled();
  await render(<ErrorBoundary error={new Error("x")} retry={async () => {}} />);
  expect(mockReport).not.toHaveBeenCalled();
});
