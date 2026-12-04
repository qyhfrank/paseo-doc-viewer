// The continuous PDF reader's layout: every page fitted to the reader's width, stacked with a gap.
// Offsets are kept at zoom 1 and unrounded; zooming multiplies pages and gaps alike, so a point of
// the document stays at the same fraction of the body at every zoom and the pinch anchor holds.

import type { PageSizeRun } from "../shared/rpc";

export interface PageLayout {
  count: number;
  width: number;
  gap: number;
  // tops[i] is where page i starts; tops[count] is the height of the whole body.
  tops: number[];
  height: number;
}

export interface PageRange {
  first: number;
  last: number;
}

export const PAGE_GAP = 12;

export function layoutPages(sizes: readonly PageSizeRun[], width: number, gap = PAGE_GAP): PageLayout {
  const tops: number[] = [0];
  let top = 0;
  for (const run of sizes) {
    const height = (width * run.height) / run.width;
    for (let i = 0; i < run.count; i++) {
      top += height + gap;
      tops.push(top);
    }
  }
  const count = tops.length - 1;
  if (count > 0) tops[count] -= gap;
  return { count, width, gap, tops, height: tops[count] };
}

export function pageHeight(layout: PageLayout, index: number): number {
  return layout.tops[index + 1] - layout.tops[index] - (index < layout.count - 1 ? layout.gap : 0);
}

// The page at `y` (zoom 1), counting the gap under a page as that page.
function pageAt(layout: PageLayout, y: number): number {
  let low = 0;
  let high = layout.count - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (layout.tops[middle] <= y) low = middle;
    else high = middle - 1;
  }
  return low;
}

// The pages any part of which shows in a viewport `viewport` tall scrolled to `offset`, both measured
// on the zoomed body.
export function visiblePages(layout: PageLayout, zoom: number, offset: number, viewport: number): PageRange | null {
  if (layout.count === 0 || !(viewport > 0)) return null;
  const top = Math.max(0, offset) / zoom;
  const bottom = Math.max(top, (offset + viewport) / zoom);
  let first = pageAt(layout, top);
  // The viewport may start in the gap under a page: that page is not showing.
  if (first < layout.count - 1 && layout.tops[first] + pageHeight(layout, first) <= top) first++;
  return { first, last: Math.max(first, pageAt(layout, Math.min(bottom, layout.height) - 1e-6)) };
}

// The page the reader is on: the one across the middle of the viewport, or the first or last page
// when the document is scrolled to that end, where a short page never reaches the middle.
export function activePage(layout: PageLayout, zoom: number, offset: number, viewport: number): number {
  if (layout.count === 0) return 0;
  if (offset <= 0) return 0;
  if (offset + viewport >= layout.height * zoom) return layout.count - 1;
  return pageAt(layout, (offset + viewport / 2) / zoom);
}

export function widenRange(range: PageRange, by: number, count: number): PageRange {
  return { first: Math.max(0, range.first - by), last: Math.min(count - 1, range.last + by) };
}

// Pages to fetch before they show, nearest first and mostly ahead: the reader usually scrolls down.
export function prefetchOrder(range: PageRange, count: number): number[] {
  return [range.last + 1, range.first - 1, range.last + 2].filter((index) => index >= 0 && index < count);
}

// The visible pages, the one nearest `active` first.
export function nearestFirst(range: PageRange, active: number): number[] {
  const pages = Array.from({ length: range.last - range.first + 1 }, (_, i) => range.first + i);
  return pages.sort((a, b) => Math.abs(a - active) - Math.abs(b - active) || a - b);
}

export interface PageAnchor {
  index: number;
  // How far down the page, as a share of its height with its gap.
  fraction: number;
}

// Where `offset` falls in the document, in a form that survives a change of width.
export function anchorAt(layout: PageLayout, zoom: number, offset: number): PageAnchor {
  if (layout.count === 0) return { index: 0, fraction: 0 };
  const y = Math.min(Math.max(0, offset / zoom), layout.height);
  const index = pageAt(layout, y);
  return { index, fraction: (y - layout.tops[index]) / (layout.tops[index + 1] - layout.tops[index]) };
}

export function offsetOf(layout: PageLayout, zoom: number, anchor: PageAnchor): number {
  if (layout.count === 0) return 0;
  const index = Math.min(anchor.index, layout.count - 1);
  return (layout.tops[index] + anchor.fraction * (layout.tops[index + 1] - layout.tops[index])) * zoom;
}

export function pageTop(layout: PageLayout, zoom: number, index: number): number {
  return layout.tops[index] * zoom;
}
