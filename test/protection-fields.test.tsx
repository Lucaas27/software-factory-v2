import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { environmentEntries } from "../src/components/dashboard/environment-fields";
import {
  answerProtection,
  holderOf,
  ProtectionFields,
  protectionToSend,
} from "../src/components/dashboard/protection-fields";
import { suggestedProtection } from "../src/secrets/protect";

test("a kept secret shows where it may be sent and what that means", () => {
  const output = renderToStaticMarkup(
    <ProtectionFields
      name="CLOUDFLARE_API_TOKEN"
      value={suggestedProtection("CLOUDFLARE_API_TOKEN")}
      onChange={() => {}}
    />,
  );

  expect(output).toContain('value="kept" selected=""');
  expect(output).toContain("Sites it may be sent to");
  expect(output).toContain('value="api.cloudflare.com"');
  expect(output).toContain("The job gets a stand-in, never the real value.");
  expect(output).not.toContain("The job gets the real value");
});

test("a given secret says who can read it, and asks for no sites", () => {
  const output = renderToStaticMarkup(<ProtectionFields name="X" value={null} onChange={() => {}} />);

  expect(output).toContain('value="given" selected=""');
  expect(output).not.toContain("Sites it may be sent to");
  expect(output).toContain("The job gets the real value. The agent and its commands can read it.");
});

test("a known name is kept by the factory unless chosen otherwise, where the factory can", () => {
  expect(protectionToSend("CLOUDFLARE_API_TOKEN", undefined, true)).toEqual({
    hosts: ["api.cloudflare.com"],
    inBody: false,
  });
  expect(protectionToSend("CLOUDFLARE_API_TOKEN", undefined, false)).toBeUndefined();
  expect(protectionToSend("CLOUDFLARE_API_TOKEN", null, true)).toBeNull();
  expect(protectionToSend("OTHER", undefined, true)).toBeUndefined();
  expect(protectionToSend("OTHER", { hosts: ["a.example.com", " b.example.com", ""], inBody: true }, true)).toEqual({
    hosts: ["a.example.com", "b.example.com"],
    inBody: true,
  });
});

test("job variables carry their destination", () => {
  const rows = [
    { name: " SUPABASE_ACCESS_TOKEN ", value: "v".repeat(10) },
    { name: "PLAIN", value: "p" },
    { name: "", value: "" },
  ];

  expect(environmentEntries(rows, true)).toEqual([
    { name: "SUPABASE_ACCESS_TOKEN", value: "v".repeat(10), hosts: ["api.supabase.com"], inBody: false },
    { name: "PLAIN", value: "p" },
  ]);
  expect(environmentEntries(rows, false)[0]).toEqual({ name: "SUPABASE_ACCESS_TOKEN", value: "v".repeat(10) });
});

test("answering a question leaves a saved secret as it is unless the person changes it", () => {
  const saved = { CLOUDFLARE_API_TOKEN: null, KEPT: { hosts: ["a.example.com"], inBody: true } };
  const suggestion = { hosts: ["api.supabase.com"], inBody: false };

  expect(answerProtection("CLOUDFLARE_API_TOKEN", undefined, saved, true)).toBeUndefined();
  expect(answerProtection("KEPT", undefined, saved, true)).toBeUndefined();
  expect(answerProtection("KEPT", null, saved, true)).toBeNull();
  expect(answerProtection("SUPABASE_ACCESS_TOKEN", undefined, saved, true)).toEqual(suggestion);
  expect(holderOf("KEPT", undefined, saved)).toEqual(saved.KEPT);
  expect(holderOf("CLOUDFLARE_API_TOKEN", undefined, saved)).toBeNull();
  expect(holderOf("SUPABASE_ACCESS_TOKEN", undefined, saved)).toEqual(suggestion);
});

test("a choice made for one name does not follow the person to another", () => {
  const choice = { name: "FIRST", value: { hosts: ["a.example.com"], inBody: false } };

  expect(holderOf("FIRST", choice, {})).toEqual(choice.value);
  expect(holderOf("SECOND", choice, {})).toBeNull();
});
