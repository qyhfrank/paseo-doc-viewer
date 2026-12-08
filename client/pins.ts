import type { PagePin } from "../shared/viewer-state";

export type PinStatus = "current" | "changed" | "missing";

// Page numbers cannot follow inserted or deleted pages, so any rewrite asks the user to check the pin.
export function pinStatus(pin: PagePin, revision: string, count: number): PinStatus {
  if (pin.index >= count) return "missing";
  return pin.revision === revision ? "current" : "changed";
}

export function applyPendingPins(
  basePins: readonly PagePin[],
  pendingByIndex: ReadonlyMap<number, Omit<PagePin, "index"> | null>,
): PagePin[] {
  const pins = new Map(basePins.map((pin) => [pin.index, pin]));
  for (const [index, pin] of pendingByIndex) {
    if (pin === null) pins.delete(index);
    else {
      const label = pin.label?.trim();
      pins.set(index, { index, revision: pin.revision, ...(label ? { label } : {}) });
    }
  }
  return [...pins.values()].sort((a, b) => a.index - b.index);
}
