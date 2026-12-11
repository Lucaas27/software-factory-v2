import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { RecentJobList } from "../src/components/pages/dashboard-page";

test("each recent job opens that job on the Work page", () => {
  const job = {
    id: "11111111-1111-4111-8111-111111111111",
    number: 4,
    repositoryId: "repo",
    title: "Add scores",
    description: "",
    provider: "claude" as const,
    workerId: null,
    changeType: "feat" as const,
    state: "queued" as const,
    version: 1,
    createdAt: "2026-12-10T10:00:00.000Z",
  };
  const output = renderToStaticMarkup(<RecentJobList jobs={[job]} />);

  expect(output).toMatch(/<a [^>]*href="\/work#job-11111111-1111-4111-8111-111111111111"[^>]*>.*Add scores.*<\/a>/);
});
