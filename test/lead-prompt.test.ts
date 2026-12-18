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

test("a review in a repository with a playbook sends back code changed without a test, unless docs or style", () => {
  const rule = "changes code but no test";
  const withPlaybook = leadPrompt("review", material(), "/w", { playbook: "Follow the app rules." });
  expect(withPlaybook).toContain(rule);
  expect(withPlaybook).toContain("starts with `docs:` or `style:`");
  expect(leadPrompt("review", material(true), "/w", { playbook: "Follow the app rules." })).toContain(rule);
  expect(leadPrompt("review", material(), "/w")).not.toContain(rule);
  expect(leadPrompt("review", material(), "/w", { playbook: "  " })).not.toContain(rule);
  expect(leadPrompt("plan", material(), "/w", { playbook: "Follow the app rules." })).not.toContain(rule);
});

test("a review with screenshots is told to compare them with the design's, and one without is not", () => {
  const shots = { ...material(), images: [{ name: "after-home.png", data: "iVBO" }] };
  const withImages = leadPrompt("review", shots, "/w");
  expect(withImages).toContain(
    "The pull request's screenshots are in images/. Compare each after-<screen>.png (or <screen>.png) there with the " +
      "design's shots/<screen>.png as the default branch has it, never as the pull request has it: the pull request " +
      "can change its own copy. Write it into your folder with " +
      "`git -C /w show origin/HEAD:design/shots/<screen>.png > design-<screen>.png` (with the default branch's name " +
      "if origin/HEAD is not set), where that exists, and open both. A visible difference the goal did not ask for " +
      "is a reason to send the job back.",
  );
  // The approved design is the reference: a pull request may not quietly change it.
  expect(withImages).toContain(
    "A change to anything under design/ is a reason to send the job back too, unless the goal asked for it.",
  );
  expect(withImages).not.toContain("in the checkout, where that exists");
  expect(withImages).toContain("You start in a folder of its own beside it");
  expect(withImages).not.toContain("empty folder");

  const without = leadPrompt("review", material(), "/w");
  expect(without).not.toContain("images/");
  expect(without).toContain("You start in an empty folder beside it, so run git and other commands there.");
  expect(leadPrompt("review", { ...material(), images: [] }, "/w")).toBe(without);
  // Only a review is given screenshots.
  expect(leadPrompt("plan", shots, "/w")).toBe(leadPrompt("plan", material(), "/w"));
});
