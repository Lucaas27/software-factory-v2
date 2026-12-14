import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import type { Job } from "../../jobs/model";
import { JobActions } from "./job-actions";
import { StartOver } from "./start-over";

const hooks = vi.hoisted(() => ({
  active: false,
  cursor: 0,
  values: [] as unknown[],
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();

  return {
    ...actual,
    useState(initial: unknown) {
      if (!hooks.active) {
        return actual.useState(initial);
      }

      const index = hooks.cursor++;

      if (!(index in hooks.values)) {
        hooks.values[index] = initial;
      }

      return [
        hooks.values[index],
        (value: unknown) => {
          hooks.values[index] = value;
        },
      ];
    },
    useRef(initial: unknown) {
      if (!hooks.active) {
        return actual.useRef(initial);
      }

      const index = hooks.cursor++;

      if (!(index in hooks.values)) {
        hooks.values[index] = { current: initial };
      }

      return hooks.values[index];
    },
  };
});

const job: Job = {
  id: "c73e536e-4e16-4328-8ea4-ad5bf3dfc478",
  repositoryId: "repository",
  title: "Test job",
  description: "",
  provider: "claude",
  workerId: null,
  changeType: "chore",
  state: "queued",
  version: 3,
  createdAt: "2026-01-01T00:00:00.000Z",
};

type ElementProps = {
  children?: ReactNode;
  disabled?: boolean;
  onClick?: () => void;
  onToggle?: (event: { currentTarget: { open: boolean } }) => void;
};

function elements(node: ReactNode): ReactElement<ElementProps>[] {
  if (!isValidElement<ElementProps>(node)) {
    return [];
  }

  return [node, ...Children.toArray(node.props.children).flatMap(elements)];
}

function render(current: Job, onRefresh = () => Promise.resolve()) {
  hooks.active = true;
  hooks.cursor = 0;

  try {
    const wrapper = JobActions({ job: current, onRefresh });
    const component = wrapper.type as (props: typeof wrapper.props) => ReactElement;
    return component(wrapper.props);
  } finally {
    hooks.active = false;
  }
}

function button(tree: ReactNode, label: string) {
  const element = elements(tree).find((item) => item.type === "button" && item.props.children === label);
  expect(element, `Button "${label}" should exist`).toBeDefined();
  return element!;
}

afterEach(() => {
  hooks.values = [];
  hooks.cursor = 0;
  hooks.active = false;
  vi.unstubAllGlobals();
});

test("handoff loads only on opening the disclosure, not on render or closing", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ handoff: null }));
  vi.stubGlobal("fetch", fetch);
  const tree = render(job);
  const details = elements(tree).find((item) => item.type === "details")!;

  expect(fetch).not.toHaveBeenCalled();
  details.props.onToggle!({ currentTarget: { open: true } });
  await vi.waitFor(() => {
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  const updated = render(job);
  const loadedDetails = elements(updated).find((item) => item.type === "details")!;
  loadedDetails.props.onToggle!({ currentTarget: { open: false } });
  loadedDetails.props.onToggle!({ currentTarget: { open: true } });
  expect(fetch).toHaveBeenCalledTimes(1);
});

test.each(["success", "ambiguous"] as const)(
  "%s writes stay locked after a swallowed or queued refresh until newer props arrive",
  async (outcome) => {
    const fetch =
      outcome === "success"
        ? vi.fn().mockResolvedValue(Response.json({ job: { ...job, state: "stopped", version: 4 } }))
        : vi.fn().mockRejectedValue(new Error("Lost response"));
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("fetch", fetch);

    button(render(job, onRefresh), "Stop job").props.onClick!();
    button(render(job, onRefresh), "Confirm stop job").props.onClick!();

    await vi.waitFor(() => {
      expect(button(render(job, onRefresh), "Refresh job state").props.disabled).toBe(false);
    });

    expect(button(render(job, onRefresh), "Stop job").props.disabled).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);

    const newer = { ...job, state: "stopped" as const, version: 4 };
    expect(button(render(newer, onRefresh), "Retry job").props.disabled).toBe(false);
  },
);

test.each(["ambiguous", "conflict"] as const)(
  "same-version recovery after %s permits only an explicit retry of the original CAS",
  async (outcome) => {
    const ready: Job = { ...job, state: "ready" };
    const fetch = vi.fn();

    if (outcome === "ambiguous") {
      fetch.mockRejectedValueOnce(new Error("Lost response"));
    } else {
      fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
    }

    fetch
      .mockResolvedValueOnce(Response.json({ job: ready }))
      .mockResolvedValueOnce(Response.json({ job: { ...ready, state: "done", version: 4 } }));
    vi.stubGlobal("fetch", fetch);
    const onRefresh = vi.fn().mockResolvedValue(undefined);

    button(render(ready, onRefresh), "Mark done").props.onClick!();
    button(render(ready, onRefresh), "Confirm mark done").props.onClick!();

    await vi.waitFor(() => {
      expect(button(render(ready, onRefresh), "Refresh job state").props.disabled).toBe(false);
    });

    expect(button(render(ready, onRefresh), "Mark done").props.disabled).toBe(true);
    expect(button(render(ready, onRefresh), "Stop job").props.disabled).toBe(true);
    button(render(ready, onRefresh), "Refresh job state").props.onClick!();

    await vi.waitFor(() => {
      expect(button(render(ready, onRefresh), "Mark done").props.disabled).toBe(false);
    });

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][0]).toBe(`/api/v1/jobs/${ready.id}`);
    expect(fetch.mock.calls[1][1]).toMatchObject({
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
    });
    expect(button(render(ready, onRefresh), "Stop job").props.disabled).toBe(true);

    button(render(ready, onRefresh), "Mark done").props.onClick!();
    button(render(ready, onRefresh), "Confirm mark done").props.onClick!();

    await vi.waitFor(() => {
      expect(onRefresh).toHaveBeenCalledTimes(1);
    });

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls[2][1].body).toBe(fetch.mock.calls[0][1].body);
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({ version: 3, state: "done" });
    expect(button(render(ready, onRefresh), "Mark done").props.disabled).toBe(true);
    expect(button(render(ready, onRefresh), "Stop job").props.disabled).toBe(true);
  },
);

test("reconciliation with a newer version uses the fetched version for subsequent actions", async () => {
  const stopped: Job = { ...job, state: "stopped", version: 4 };
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new Error("Lost response"))
    .mockResolvedValueOnce(Response.json({ job: stopped }))
    .mockResolvedValueOnce(Response.json({ job: { ...stopped, state: "queued", version: 5 } }));
  vi.stubGlobal("fetch", fetch);
  const onRefresh = vi.fn().mockResolvedValue(undefined);

  button(render(job, onRefresh), "Stop job").props.onClick!();
  button(render(job, onRefresh), "Confirm stop job").props.onClick!();

  await vi.waitFor(() => {
    expect(button(render(job, onRefresh), "Refresh job state").props.disabled).toBe(false);
  });

  button(render(job, onRefresh), "Refresh job state").props.onClick!();

  await vi.waitFor(() => {
    expect(button(render(job, onRefresh), "Retry job").props.disabled).toBe(false);
  });

  button(render(job, onRefresh), "Retry job").props.onClick!();
  button(render(job, onRefresh), "Confirm retry job").props.onClick!();

  await vi.waitFor(() => {
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({ version: 4, state: "queued" });
});

test("a retry refused for the attempt limit offers Retry anyway, which resends with the override", async () => {
  const failed = { ...job, state: "failed" as const };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: "retry_limit", message: "This job has used 3 of 3 attempts. Retry anyway to run it again." } },
        { status: 409 },
      ),
    )
    .mockResolvedValueOnce(Response.json({ job: { ...failed, state: "queued", version: 4 } }));
  vi.stubGlobal("fetch", fetch);

  button(render(failed), "Retry job").props.onClick!();
  button(render(failed), "Confirm retry job").props.onClick!();

  await vi.waitFor(() => {
    expect(
      elements(render(failed)).some((item) => item.type === "button" && item.props.children === "Retry anyway"),
    ).toBe(true);
  });
  // A clear refusal leaves nothing to reconcile: the other controls stay usable.
  expect(button(render(failed), "Retry job").props.disabled).toBe(false);
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ version: 3, state: "queued" });

  button(render(failed), "Retry anyway").props.onClick!();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ version: 3, state: "queued", retryAnyway: true });
});

test("a retry can be ticked to start over, and is not by default", async () => {
  const failed = { ...job, state: "failed" as const };
  const fetch = vi.fn().mockResolvedValue(Response.json({ job: { ...failed, state: "queued", version: 4 } }));
  vi.stubGlobal("fetch", fetch);

  button(render(failed), "Retry job").props.onClick!();
  const box = elements(render(failed)).find((item) => item.type === StartOver)!;
  expect((box.props as { checked?: boolean }).checked).toBe(false);
  (box.props as unknown as { onChange: (event: { target: { checked: boolean } }) => void }).onChange({
    target: { checked: true },
  });
  button(render(failed), "Confirm retry job").props.onClick!();

  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ version: 3, state: "queued", startOver: true });
});
