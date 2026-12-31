import * as React from "react";
import { cx } from "@/components/ui/primitives";

/** Something AI worked out, in the one colour that says so. */
export function AiNote({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cx("flex items-start gap-2.5 rounded-control border border-ai-line bg-ai-soft px-3.5 py-2.5 text-[13px] text-pretty text-ai", className)}>
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" aria-hidden="true" className="mt-[2px] shrink-0">
        <path d="M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2z" />
      </svg>
      <div className="min-w-0 flex-1">
        <span className="sr-only">AI: </span>
        {children}
      </div>
    </div>
  );
}
