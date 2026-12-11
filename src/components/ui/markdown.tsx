import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { cn } from "../../lib/cn";

const external = { target: "_blank", rel: "noreferrer noopener" } as const;

/**
 * Text written in markdown by people, issues and agents. HTML in it is dropped, and a picture is only a link, so
 * opening a page never fetches an address someone put in an issue.
 */
export function Markdown({
  children,
  className,
  breaks = true,
}: {
  children: string;
  className?: string;
  // Keep each line break, as issues and chats do. Off for files wrapped at a fixed width.
  breaks?: boolean;
}) {
  return (
    <div className={cn("markdown", className)}>
      <ReactMarkdown
        skipHtml
        remarkPlugins={breaks ? [remarkGfm, remarkBreaks] : [remarkGfm]}
        components={{
          a: ({ href, children: label }) => (
            <a href={href} {...external}>
              {label}
            </a>
          ),
          img: ({ src, alt }) => (
            <a href={typeof src === "string" ? src : undefined} {...external}>
              {alt || "image"}
            </a>
          ),
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}

/** The words of a markdown text, for a preview of a line or two. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/^\s*(```|~~~).*$/gm, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(#{1,6}|>|[-*+]|\d+\.)\s+(\[[ xX]\]\s+)?/gm, "")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
