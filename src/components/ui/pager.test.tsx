import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Pager, paginate } from "./pager";

it("slices a list into pages and stays on a real page when the list shrinks", () => {
  const items = [1, 2, 3, 4, 5, 6, 7];

  expect(paginate(items, 0, 3)).toEqual({ items: [1, 2, 3], page: 0, pages: 3 });
  expect(paginate(items, 2, 3)).toEqual({ items: [7], page: 2, pages: 3 });
  expect(paginate(items, 9, 3)).toEqual({ items: [7], page: 2, pages: 3 });
  expect(paginate([], 0, 3)).toEqual({ items: [], page: 0, pages: 1 });
});

it("shows where you are, and nothing when there is only one page", () => {
  const html = renderToStaticMarkup(<Pager page={0} pages={3} onPage={() => {}} />);

  expect(html).toContain("Page 1 of 3");
  expect(html).toMatch(/<button[^>]*disabled[^>]*>(?:(?!<\/button>).)*Previous/);
  expect(renderToStaticMarkup(<Pager page={0} pages={1} onPage={() => {}} />)).toBe("");
});
