import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { PlannedJobCard } from "../src/components/goals/plan-editor";
import { goalPlan } from "../src/goals/plan.ts";

const plan = goalPlan.parse({
  summary: "s",
  jobs: [
    { title: "Guest sign-in" },
    { title: "Old ticket", description: "Change app.dart" },
    {
      title: "Prove who you are to the server",
      outcome: "The server knows which requests are yours.",
      description: "Add me_api_client.dart",
      acceptanceCriteria: ["Profile requests include your sign-in"],
      dependsOn: [0],
    },
  ],
});

const card = (index: number, editing: boolean, readOnly = false) =>
  renderToStaticMarkup(
    <PlannedJobCard
      job={plan.jobs[index]}
      index={index}
      plan={plan}
      readOnly={readOnly}
      editing={editing}
      onEdit={() => {}}
      onMove={() => {}}
      onChange={() => {}}
    />,
  );

test("a ticket is read first: what you get, the checks, what it starts after, detail folded away", () => {
  const output = card(2, false);

  expect(output).toContain("The server knows which requests are yours.");
  expect(output).toContain("Done when");
  expect(output).toContain("New feature");
  expect(output).toContain("Profile requests include your sign-in");
  expect(output).toContain("Starts after: 1 · Guest sign-in");
  expect(output).toMatch(/<details(?![^>]* open)[^>]*><summary[^>]*>Technical details/);
  expect(output).toContain("Edit");
  expect(output).not.toContain("<textarea");
});

test("a ticket with no plain line shows its detail", () => {
  expect(card(1, false)).toMatch(/<details[^>]* open=""[^>]*><summary[^>]*>Technical details/);
});

test("the form appears only when editing, and never for a plan that cannot change", () => {
  expect(card(2, true)).toContain("What you get");
  expect(card(2, true)).toContain("<textarea");
  expect(card(2, true, true)).not.toContain("<textarea");
  expect(card(2, false, true)).not.toContain(">Edit<");
  expect(card(2, false, true)).toContain("New feature");
});
