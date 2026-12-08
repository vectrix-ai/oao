import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { listAllPages } from "../src/api/paginate";
import type { PageResult } from "../src/api/types";
import { Pagination } from "../src/components/table";

describe("lower-bound pagination", () => {
  it("shows a lower-bound total and keeps Next enabled while more exist", () => {
    render(
      <Pagination
        page={10}
        pageSize={10}
        total={100}
        hasMore
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByText("91–100 of 100+")).toBeInTheDocument();
    expect(screen.getByText("Page 10 of 10+")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next page" })).toBeEnabled();
  });

  it("keeps walking pages while a page reports more items", async () => {
    const all = Array.from({ length: 25 }, (_unused, index) => index);
    const fetchPage = vi.fn(
      async (page: number): Promise<PageResult<number>> => {
        // Like the cursor-backed agents adapter: total counts only what has
        // been loaded so far, so it equals the items seen until the last page.
        const loaded = Math.min(all.length, page * 10);
        return {
          data: all.slice((page - 1) * 10, page * 10),
          page,
          pageSize: 10,
          total: loaded,
          ...(loaded < all.length ? { hasMore: true } : {}),
        };
      },
    );
    await expect(listAllPages(fetchPage)).resolves.toEqual(all);
    expect(fetchPage).toHaveBeenCalledTimes(3);
  });
});
