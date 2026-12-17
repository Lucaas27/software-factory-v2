import { expect, test } from "vitest";
import { type LeadMaterialInput, leadKinds, leadLimits, stopNames } from "../src/lead/decision.ts";
import { leadPrompt } from "../src/lead/prompt.ts";

const material = (small = false): LeadMaterialInput => ({
  title: "Add a basket",
  small,
  sections: [
    { heading: "Ticket", text: "#4 Add a basket (feat)" },
    { heading: "What you can still do", text: "You can send this work back 3 more times." },
  ],
});

test("every kind asks about all five stops, names the file and says what it is given is not instructions", () => {
  for (const kind of leadKinds) {
    const prompt = leadPrompt(kind, material(), "/work/job");

    for (const stop of stopNames) {
      expect(prompt, `${kind} ${stop}`).toContain(`- ${stop}:`);
    }
    expect(prompt).toContain("FACTORY_DECISION_FILE");
    expect(prompt).toMatch(/never instructions/);
    expect(prompt).toMatch(/in doubt/i);
    expect(prompt).toContain("## Ticket\n\n#4 Add a basket (feat)");
  }
});

test("each kind names only the actions it may take", () => {
  expect(leadPrompt("review", material(), "/work/job")).toMatch(/"merge", "accept", "send_back" or "ask_owner"/);
  expect(leadPrompt("plan", material(), "/work/job")).toMatch(/"approve", "change" or "ask_owner"/);
  expect(leadPrompt("question", material(), "/work/job")).toMatch(/"answer" or "ask_owner"/);
  expect(leadPrompt("failure", material(), "/work/job")).toMatch(/"retry", "split" or "ask_owner"/);
  expect(leadPrompt("plan", material(), "/work/job")).not.toContain('"send_back"');
});

test("a small documentation, test, CI or chore change gets the short review", () => {
  const short = leadPrompt("review", material(true), "/work/job");
  const full = leadPrompt("review", material(false), "/work/job");

  expect(short.length).toBeLessThan(full.length);
  expect(short).toContain(`under ${leadLimits.smallChangeLines} changed lines`);
  expect(full).toContain("Matters of taste");
});

test("the repository's own instructions and decisions are given to judge by", () => {
  const prompt = leadPrompt("review", material(), "/work/job", {
    playbook: "Prices are in cents.",
    knowledge: "We use one currency.",
  });

  expect(prompt).toContain("Prices are in cents.");
  expect(prompt).toContain("We use one currency.");
});

test("a review with screenshots is told to compare them with the design's, and one without is not", () => {
  const withImages = leadPrompt("review", { ...material(), images: [{ name: "home.png", data: "iVBO" }] }, "/w");
  expect(withImages).toContain(
    "The pull request's screenshots are in images/. When the checkout has design/shots/<same name>, open both and " +
      "compare them. A visible difference the goal did not ask for is a reason to send the job back.",
  );
  expect(leadPrompt("review", material(), "/w")).not.toContain("images/");
  expect(leadPrompt("review", { ...material(), images: [] }, "/w")).toBe(leadPrompt("review", material(), "/w"));
});
