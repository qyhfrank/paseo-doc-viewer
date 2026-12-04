import { describe, expect, it } from "vitest";
import { activePage, anchorAt, layoutPages, nearestFirst, offsetOf, pageHeight, pageTop, prefetchOrder, visiblePages, widenRange } from "../client/page-layout.ts";

// Letter pages, with one wide page third.
const SIZES = [{ count: 2, width: 612, height: 792 }, { count: 1, width: 1224, height: 612 }, { count: 7, width: 612, height: 792 }];

describe("continuous page layout", () => {
  it("places every page from its size alone, with one gap between pages", () => {
    const layout = layoutPages(SIZES, 612, 12);
    expect(layout.count).toBe(10);
    expect(layout.tops.slice(0, 4)).toEqual([0, 804, 1608, 1608 + 306 + 12]);
    expect(pageHeight(layout, 0)).toBe(792);
    expect(pageHeight(layout, 2)).toBe(306);
    expect(pageHeight(layout, 9)).toBe(792);
    // No gap after the last page.
    expect(layout.height).toBe(9 * 792 + 306 + 9 * 12);
  });

  it("keeps fractional heights instead of rounding each page", () => {
    const layout = layoutPages([{ count: 1000, width: 595.28, height: 841.89 }], 800, 12);
    const height = (800 * 841.89) / 595.28;
    expect(pageHeight(layout, 500)).toBeCloseTo(height, 6);
    expect(layout.tops[999]).toBeCloseTo(999 * (height + 12), 4);
  });

  it("scales pages and gaps alike when zoomed", () => {
    const layout = layoutPages(SIZES, 612, 12);
    expect(pageTop(layout, 2, 3)).toBe(layout.tops[3] * 2);
    for (const zoom of [1, 1.5, 3]) {
      expect(visiblePages(layout, zoom, 804 * zoom, 500 * zoom)).toEqual(visiblePages(layout, 1, 804, 500));
      expect(activePage(layout, zoom, 2000 * zoom, 600 * zoom)).toBe(activePage(layout, 1, 2000, 600));
    }
  });

  it("lists the pages any part of which is in the viewport", () => {
    const layout = layoutPages(SIZES, 612, 12);
    expect(visiblePages(layout, 1, 0, 700)).toEqual({ first: 0, last: 0 });
    expect(visiblePages(layout, 1, 100, 700)).toEqual({ first: 0, last: 0 });
    expect(visiblePages(layout, 1, 100, 705)).toEqual({ first: 0, last: 1 });
    // Starting in the gap under page 1, that page is not showing.
    expect(visiblePages(layout, 1, 795, 100)).toEqual({ first: 1, last: 1 });
    expect(visiblePages(layout, 1, 1500, 900)).toEqual({ first: 1, last: 3 });
    expect(visiblePages(layout, 1, layout.height - 10, 900)).toEqual({ first: 9, last: 9 });
    // An overscrolled viewport still names the first page.
    expect(visiblePages(layout, 1, -40, 300)).toEqual({ first: 0, last: 0 });
    expect(visiblePages(layout, 1, 0, 0)).toBeNull();
    expect(visiblePages(layoutPages([], 612), 1, 0, 700)).toBeNull();
  });

  it("names the page across the middle of the viewport as active", () => {
    const layout = layoutPages(SIZES, 612, 12);
    expect(activePage(layout, 1, 300, 800)).toBe(0);
    expect(activePage(layout, 1, 405, 800)).toBe(1);
    // The gap under a page counts as that page.
    expect(activePage(layout, 1, 795 - 400, 800)).toBe(0);
    expect(activePage(layout, 1, 1300, 800)).toBe(2);
  });

  it("names the first and last page at the ends, where short pages never reach the middle", () => {
    const slides = layoutPages([{ count: 6, width: 1600, height: 400 }], 800, 12);
    expect(pageHeight(slides, 0)).toBe(200);
    expect(activePage(slides, 1, 0, 900)).toBe(0);
    expect(activePage(slides, 1, 100, 900)).toBe(2);
    expect(activePage(slides, 1, slides.height - 900, 900)).toBe(5);
    expect(activePage(layoutPages([], 800), 1, 0, 900)).toBe(0);
  });

  it("widens a range within the document and orders what to fetch", () => {
    expect(widenRange({ first: 0, last: 1 }, 1, 10)).toEqual({ first: 0, last: 2 });
    expect(widenRange({ first: 8, last: 9 }, 4, 10)).toEqual({ first: 4, last: 9 });
    expect(prefetchOrder({ first: 3, last: 4 }, 10)).toEqual([5, 2, 6]);
    expect(prefetchOrder({ first: 0, last: 0 }, 2)).toEqual([1]);
    expect(prefetchOrder({ first: 9, last: 9 }, 10)).toEqual([8]);
    expect(nearestFirst({ first: 3, last: 6 }, 5)).toEqual([5, 4, 6, 3]);
    expect(nearestFirst({ first: 3, last: 4 }, 0)).toEqual([3, 4]);
  });

  it("keeps the reading position when the reader's width changes", () => {
    const wide = layoutPages(SIZES, 900, 12);
    const narrow = layoutPages(SIZES, 360, 12);
    const anchor = anchorAt(wide, 1.5, (wide.tops[4] + 300) * 1.5);
    expect(anchor.index).toBe(4);
    const offset = offsetOf(narrow, 1.5, anchor);
    expect(anchorAt(narrow, 1.5, offset).index).toBe(4);
    expect(anchorAt(narrow, 1.5, offset).fraction).toBeCloseTo(anchor.fraction, 9);
    expect(offsetOf(wide, 1.5, anchor)).toBeCloseTo((wide.tops[4] + 300) * 1.5, 6);
    // A document that lost pages opens at its last page.
    expect(offsetOf(layoutPages([{ count: 2, width: 612, height: 792 }], 612), 1, { index: 7, fraction: 0 })).toBe(804);
  });
});
