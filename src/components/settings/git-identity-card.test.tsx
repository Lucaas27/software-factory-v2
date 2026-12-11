import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { GitIdentityCard } from "./git-identity-card";

it("shows name and email boxes that stay off until the saved author has loaded, and no way to clear yet", () => {
  const html = renderToStaticMarkup(<GitIdentityCard />);

  expect(html).toContain("Commit author");
  expect(html).toContain("for both author and committer");
  expect(html.match(/<input[^>]*disabled/g)).toHaveLength(2);
  expect(html).toContain('type="email"');
  expect(html).not.toContain("Use the default");
});
