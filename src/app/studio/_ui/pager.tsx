"use client";

import { Button } from "@/components/ui/primitives";

/** Previous / next under a list drawn a page at a time. Draws nothing where there is one page. */
export function Pager({ page, pageCount, onPage }: { page: number; pageCount: number; onPage: (page: number) => void }) {
  if (pageCount <= 1) return null;
  return (
    <div className="flex items-center justify-end gap-2 border-t border-divider px-4 py-2 text-sm">
      <span className="mr-auto text-muted">
        Page {page} of {pageCount}
      </span>
      <Button size="sm" onClick={() => onPage(page - 1)} disabled={page <= 1}>
        Previous
      </Button>
      <Button size="sm" onClick={() => onPage(page + 1)} disabled={page >= pageCount}>
        Next
      </Button>
    </div>
  );
}
