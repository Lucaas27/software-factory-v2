import { describe, expect, test } from "vitest";
import { decisionProblem, leadDecision, stopsRaised } from "../src/lead/decision.ts";

const noStops = { release: false, spending: false, access: false, data_deletion: false, product_change: false };
const job = (title: string, dependsOn: number[] = []) => ({ title, dependsOn });
const valid = (kind: Parameters<typeof leadDecision>[0], value: object) =>
  leadDecision(kind).safeParse({ reason: "Because", stops: noStops, ...value }).success;

describe("what the lead may decide", () => {
  test("each subject has its own actions", () => {
    expect(valid("review", { action: "merge" })).toBe(true);
    expect(valid("review", { action: "accept" })).toBe(true);
    expect(valid("plan", { action: "approve" })).toBe(true);
    expect(valid("review", { action: "approve" })).toBe(false);
    expect(valid("question", { action: "merge" })).toBe(false);
    expect(valid("failure", { action: "approve" })).toBe(false);
  });

  test("every stop needs an answer", () => {
    expect(valid("review", { action: "merge", stops: { spending: false } })).toBe(false);
    expect(valid("review", { action: "merge", stops: undefined })).toBe(false);
  });

  test("an action that says something needs the words", () => {
    for (const [kind, action] of [
      ["review", "send_back"],
      ["plan", "change"],
      ["question", "answer"],
      ["failure", "retry"],
      ["review", "ask_owner"],
    ] as const) {
      expect(valid(kind, { action })).toBe(false);
      expect(valid(kind, { action, text: "  " })).toBe(false);
      expect(valid(kind, { action, text: "Add the missing test" })).toBe(true);
      expect(valid(kind, { action, text: "x".repeat(4_001) })).toBe(false);
    }
  });

  test("a split makes 2 to 5 jobs that can be put in order", () => {
    const split = (jobs: object[]) => valid("failure", { action: "split", jobs });
    expect(split([job("A")])).toBe(false);
    expect(split([job("A"), job("B", [0])])).toBe(true);
    expect(split([job("A", [1]), job("B", [0])])).toBe(false);
    expect(split([job("A"), job("B", [4])])).toBe(false);
    expect(split(["A", "B", "C", "D", "E", "F"].map((title) => job(title)))).toBe(false);
  });

  test("a reason is needed and unknown fields are refused", () => {
    expect(valid("review", { action: "merge", reason: "" })).toBe(false);
    expect(valid("review", { action: "merge", release: true })).toBe(false);
  });

  test("says which stops were raised, and what is wrong with a bad file", () => {
    const decision = leadDecision("review").parse({
      action: "merge",
      reason: "Fine",
      stops: { ...noStops, spending: true, product_change: true },
    });
    expect(stopsRaised(decision)).toEqual(["spending", "product_change"]);
    const bad = leadDecision("review").safeParse({ action: "merge", reason: "Fine", stops: { spending: false } });
    expect(bad.success ? "" : decisionProblem(bad.error)).toContain("stops.");
  });
});
