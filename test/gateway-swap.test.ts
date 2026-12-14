import { expect, test } from "vitest";
import { inward, replaced } from "../src/gateway/swap.ts";

test("a secret that contains another is hidden whole", () => {
  const swap = (real: string, standIn: string) => ({ name: "N", real, standIn, hosts: ["a.example"], inBody: false });
  const pairs = inward([swap("p4ssw0rd-value", "x8qkf0lz-value"), swap("db://u:p4ssw0rd-value@db", "zz://q:mmmm@db")]);

  expect(replaced("url=db://u:p4ssw0rd-value@db password=p4ssw0rd-value", pairs)).toBe(
    "url=zz://q:mmmm@db password=x8qkf0lz-value",
  );
});
