import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { SharedSecretList, TokenList } from "./tokens-card";

const token = (name: "claude_oauth" | "github_account" | "github_read" | "github_publish" | "bitbucket_publish") => ({
  name,
  variable: "X",
  source: null,
  hint: null,
  updatedAt: null,
});

it("shows nothing for GitHub, which signing in connects, and keeps the Bitbucket token", () => {
  const html = renderToStaticMarkup(
    <TokenList
      tokens={[
        token("claude_oauth"),
        token("github_account"),
        token("github_read"),
        token("github_publish"),
        token("bitbucket_publish"),
      ]}
      onChanged={() => {}}
    />,
  );

  expect(html).not.toContain("GitHub read token");
  expect(html).not.toContain("GitHub publish token");
  expect(html).not.toContain("GitHub account");
  expect(html).toContain("Bitbucket publish token");
  expect(html.match(/Add token/g)).toHaveLength(2);
});

it("shows Saved with no ends-in for a secret that has no hint, and the last four for one that has", () => {
  const saved = (name: "app_review_contact" | "expo", hint: string) => ({
    name,
    variable: "X",
    source: "settings" as const,
    hint,
    updatedAt: 1,
  });
  const contact = renderToStaticMarkup(
    <SharedSecretList tokens={[saved("app_review_contact", "")]} onChanged={() => {}} />,
  );
  const expo = renderToStaticMarkup(<SharedSecretList tokens={[saved("expo", "1234")]} onChanged={() => {}} />);

  expect(contact).toContain("Saved");
  expect(contact).not.toContain("ends in");
  expect(expo).toContain("Saved, ends in 1234");
});

it("sets the four App Store secrets apart as optional, and has no long JSON example to overflow the card", () => {
  const apple = (
    name: "app_store_connect_key" | "app_store_connect_key_id" | "app_store_connect_issuer" | "app_review_contact",
  ) => ({
    name,
    source: null,
    hint: null,
    updatedAt: null,
  });
  const html = renderToStaticMarkup(
    <SharedSecretList
      tokens={[
        { name: "expo", source: null, hint: null, updatedAt: null },
        apple("app_store_connect_key"),
        apple("app_store_connect_key_id"),
        apple("app_store_connect_issuer"),
        apple("app_review_contact"),
      ]}
      onChanged={() => {}}
    />,
  );

  expect(html).toContain("App Store");
  expect(html).toContain("Optional");
  expect(html).toContain("phone apps only");
  expect(html).toContain("Expo token");
  expect(html).toContain("builds the phone app");
  expect(html.indexOf("Expo token")).toBeLessThan(html.indexOf("App Store (phone apps only)"));
  expect(html).not.toContain("firstName");
  expect(html).not.toContain("base64");
});
