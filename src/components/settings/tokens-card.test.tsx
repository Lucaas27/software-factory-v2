import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { TokenList } from "./tokens-card";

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
