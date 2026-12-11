import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Markdown, plainText } from "./markdown";

const render = (text: string) => renderToStaticMarkup(<Markdown>{text}</Markdown>);

it("renders the markdown of an issue", () => {
  const html = render("## Steps\n\n- [x] one\n- **two**\n\n| a |\n| - |\n| 1 |\n\n```sh\nnpm test\n```\nfirst\nsecond");

  expect(html).toContain("<h2>Steps</h2>");
  expect(html).toContain("<strong>two</strong>");
  expect(html).toContain('type="checkbox"');
  expect(html).toContain("<table>");
  expect(html).toContain("npm test");
  expect(html).toContain("first<br/>");
});

it("runs no HTML, script links or remote images from the text", () => {
  const html = render(
    '<script>alert(1)</script><img src="https://x.example/p.png">\n\n' +
      "[click](javascript:alert(1)) ![shot](https://x.example/s.png)\n<!-- template hint -->",
  );

  expect(html).not.toContain("<script");
  expect(html).not.toContain("<img");
  expect(html).not.toContain("javascript:");
  expect(html).not.toContain("template hint");
  expect(html).toContain('href="https://x.example/s.png"');
  expect(html).toContain('rel="noreferrer noopener"');
});

it("drops the markup from short previews", () => {
  expect(plainText("<!-- hint -->\n## Title\n- **bold** and `code` [link](https://x.example)")).toBe(
    "Title bold and code link",
  );
});
