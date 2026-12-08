import { ChevronLeft, ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { IconButton } from "./button";

/**
 * Bordered table shell with its own horizontal scroll container, so wide data
 * never forces the page to scroll sideways.
 */
export function TableCard({
  label,
  caption,
  children,
  footer,
}: {
  readonly label: string;
  readonly caption?: string;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
}) {
  return (
    <section className="table-card">
      <div
        className="table-scroll"
        role="region"
        aria-label={label}
        tabIndex={0}
      >
        <table>
          {caption ? <caption className="sr-only">{caption}</caption> : null}
          {children}
        </table>
      </div>
      {footer}
    </section>
  );
}

/**
 * The same table styling for a table that sits inside a flush `Panel`: the
 * panel draws the border, this adds only the horizontal scroll container.
 */
export function PanelTable({
  label,
  className,
  children,
}: {
  readonly label: string;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <div
      className={`table-scroll panel-table${className ? ` ${className}` : ""}`}
      role="region"
      aria-label={label}
      tabIndex={0}
    >
      <table>{children}</table>
    </div>
  );
}

/** Two-line identity cell: icon, name, and a mono secondary identifier. */
export function EntityCell({
  icon,
  name,
  meta,
}: {
  readonly icon: ReactNode;
  readonly name: ReactNode;
  readonly meta?: ReactNode;
}) {
  return (
    <span className="entity-link">
      <span className="entity-icon" aria-hidden="true">
        {icon}
      </span>
      <span className="entity-text">
        <strong>{name}</strong>
        {meta ? <small>{meta}</small> : null}
      </span>
    </span>
  );
}

export function Pagination({
  page,
  pageSize,
  total,
  hasMore = false,
  onChange,
}: {
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
  /** More items exist past `total`; show it as a lower bound. */
  readonly hasMore?: boolean;
  readonly onChange: (page: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const more = hasMore ? "+" : "";
  return (
    <nav className="pagination" aria-label="Pagination">
      <span>
        {total === 0
          ? "0"
          : `${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, total)}`}{" "}
        of {total}
        {more}
      </span>
      <span className="page-count">
        Page {page} of {pages}
        {more}
      </span>
      <IconButton
        label="Previous page"
        disabled={page <= 1}
        onClick={() => onChange(page - 1)}
      >
        <ChevronLeft size={16} />
      </IconButton>
      <IconButton
        label="Next page"
        disabled={page >= pages && !hasMore}
        onClick={() => onChange(page + 1)}
      >
        <ChevronRight size={16} />
      </IconButton>
    </nav>
  );
}
