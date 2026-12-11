import { expect, test } from "vitest";
import { parseRepositorySource } from "../src/repositories/parse-source.ts";

test("repository links, SSH remotes and owner/name are understood", () => {
  expect(parseRepositorySource("https://github.com/octocat/Hello-World")).toEqual({
    provider: "github",
    owner: "octocat",
    name: "Hello-World",
  });
  expect(parseRepositorySource(" github.com/octocat/hello.git/tree/main ")).toEqual({
    provider: "github",
    owner: "octocat",
    name: "hello",
  });
  expect(parseRepositorySource("git@bitbucket.org:team/app.git")).toEqual({
    provider: "bitbucket",
    owner: "team",
    name: "app",
  });
  expect(parseRepositorySource("https://bitbucket.org/team/app/src/main/")).toEqual({
    provider: "bitbucket",
    owner: "team",
    name: "app",
  });
  expect(parseRepositorySource("octocat/Hello-World")).toEqual({
    provider: "github",
    owner: "octocat",
    name: "Hello-World",
  });
});

test("other hosts and malformed names are refused", () => {
  for (const value of ["https://gitlab.com/a/b", "https://github.com/a", "a/..", "-a/b", "", "ftp://github.com/a/b"]) {
    expect(parseRepositorySource(value)).toBeNull();
  }
});
