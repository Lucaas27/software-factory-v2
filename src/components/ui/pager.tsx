import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "./button";

/** One page of a list held in full. A page past the end shows the last one. */
export function paginate<T>(items: T[], page: number, size: number): { items: T[]; page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(items.length / size));
  const current = Math.min(Math.max(page, 0), pages - 1);

  return { items: items.slice(current * size, (current + 1) * size), page: current, pages };
}

export function Pager({
  page,
  pages,
  disabled,
  onPage,
}: {
  // Counted from zero.
  page: number;
  pages: number;
  disabled?: boolean;
  onPage: (page: number) => void;
}) {
  if (pages <= 1) {
    return null;
  }

  return (
    <nav aria-label="Pages" className="mt-4 flex items-center justify-between gap-3">
      <Button variant="outline" size="sm" disabled={disabled || page <= 0} onClick={() => onPage(page - 1)}>
        <ChevronLeft />
        Previous
      </Button>
      <span className="text-xs text-muted-foreground">
        Page {page + 1} of {pages}
      </span>
      <Button variant="outline" size="sm" disabled={disabled || page >= pages - 1} onClick={() => onPage(page + 1)}>
        Next
        <ChevronRight />
      </Button>
    </nav>
  );
}
