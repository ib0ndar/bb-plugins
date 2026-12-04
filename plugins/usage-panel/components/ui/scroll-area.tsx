import * as React from "react";
import { cn } from "../../lib/utils";

/**
 * Local stand-in for bb's shared ScrollArea. The plugin used the host
 * component, which a standalone plugin cannot import; a plain scroll viewport
 * keeps the same props (`viewportProps`, `overlay`, `horizontal`).
 */
type ScrollAreaProps = React.HTMLAttributes<HTMLDivElement> & {
  viewportRef?: React.Ref<HTMLDivElement>;
  viewportProps?: React.HTMLAttributes<HTMLDivElement> & {
    [attribute: `data-${string}`]: string | number | boolean | undefined;
  };
  scrollbarClassName?: string;
  horizontal?: boolean;
  overlay?: boolean;
};

export const ScrollArea = React.forwardRef<HTMLDivElement, ScrollAreaProps>(
  (
    {
      className,
      children,
      viewportRef,
      viewportProps,
      scrollbarClassName: _scrollbarClassName,
      horizontal = false,
      overlay = false,
      ...props
    },
    ref,
  ) => (
    <div
      ref={ref}
      data-overlay-scroll-area={overlay ? "" : undefined}
      className={cn("relative overflow-hidden", className)}
      {...props}
    >
      <div
        ref={viewportRef}
        {...viewportProps}
        className={cn(
          "h-full w-full overscroll-contain rounded-[inherit] overflow-y-auto",
          horizontal && "overflow-x-auto",
          viewportProps?.className,
        )}
      >
        {children}
      </div>
    </div>
  ),
);
ScrollArea.displayName = "ScrollArea";
