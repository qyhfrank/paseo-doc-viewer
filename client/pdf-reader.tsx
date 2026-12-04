import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/react-native";
import { useQuery } from "@tanstack/react-query";
import { memo, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { ActivityIndicator, Image, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent, ScrollView, Text, View } from "react-native";
import { decodePageFrame, PAGE_IMAGE_MIME_TYPES } from "../shared/page-frame";
import { docTextRpc, pdfPageRpc, type DocTextOutput, type PageSizeRun } from "../shared/rpc";
import type { SearchBox, SearchMatch, SearchNavigation } from "../shared/search";
import { layoutClass, zoomFor, type ViewerPosition } from "../shared/viewer-state";
import { Highlight } from "./highlight";
import { pageHighlights, type PageHighlight } from "./highlights";
import { encodeBase64 } from "./media";
import { activePage, anchorAt, layoutPages, nearestFirst, offsetOf, pageHeight, type PageRange, pageTop, prefetchOrder, visiblePages, widenRange } from "./page-layout";
import { createPageLoader, type PageLoader } from "./page-loader";
import { PageMap } from "./page-map";
import { PageNavigation } from "./page-navigation";
import { clampIndex, clampOffset, pageTextNote, retryPage } from "./paging";
import { textQueryKey } from "./queries";
import { ErrorState, LoadingState, type Styles, ToolbarButton } from "./ui";
import { useFitWidth } from "./use-fit-width";
import { scrollSoon, usePinchZoom } from "./use-pinch-zoom";
import { createMediaUrl, revokeMediaUrl } from "./web";
import { ZoomButtons, ZoomGroup } from "./zoom-controls";

export interface PdfReaderProps {
  pageMap?: { compact: boolean; onClose(): void } | null;
  navigation?: SearchNavigation | null;
  searchMatches?: SearchMatch[];
  initialPosition?: ViewerPosition | null;
  onPositionChange?: (position: ViewerPosition) => void;
  workspaceId: string;
  path: string;
  revision: string;
  count: number;
  pageSizes: readonly PageSizeRun[];
  password?: string;
  theme: PluginTheme;
  styles: Styles;
  onActivePage?: (index: number) => void;
}

// Pages mounted beyond the ones showing, and how far from them a loaded image is kept.
const OVERSCAN_PAGES = 1;
const KEEP_PAGES = 4;
// Rendered pages have a white background; an empty page box matches it.
const PAGE_PAPER = "#ffffff";
// A find match lands this far down the viewport, so the lines above it show too.
const MATCH_VIEWPORT_SHARE = 1 / 3;

interface PageImage {
  uri: string;
  revocable: boolean;
}

// The web draws the bytes from an object URL. Native has no way to hand bytes to an image from plugin
// code, so it gets a data URI.
function pageImage(bytes: Uint8Array): PageImage {
  const frame = decodePageFrame(bytes);
  const mimeType = PAGE_IMAGE_MIME_TYPES[frame.format];
  const url = createMediaUrl([frame.image], mimeType);
  return url === null ? { uri: `data:${mimeType};base64,${encodeBase64([frame.image])}`, revocable: false } : { uri: url, revocable: true };
}

const sameRange = (a: PageRange | null, b: PageRange | null) => a === b || (a !== null && b !== null && a.first === b.first && a.last === b.last);

// A PDF as one continuous column of pages. The layout comes from the page sizes doc.open returned, so
// nothing moves when a page image arrives; only the pages near the viewport are mounted and loaded.
export function PdfReader({ workspaceId, path, revision, count, pageSizes, password, theme, styles, initialPosition, onPositionChange, navigation, searchMatches, pageMap, onActivePage }: PdfReaderProps) {
  const fetchPage = useRpc(pdfPageRpc);
  const fetchText = useRpc(docTextRpc);
  const toast = useToast();
  const initial = initialPosition?.type === "page" ? initialPosition : null;
  const layoutName = layoutClass(styles.compact);
  const [zoom, setZoom] = useState(initial ? zoomFor(initial, layoutName) : 1);
  const [showText, setShowText] = useState(initial?.text ?? false);
  // A search result without page boxes opens the page text, without changing the remembered mode.
  const [searchText, setSearchText] = useState(false);
  const textMode = showText || searchText;
  const [active, setActive] = useState(() => clampIndex(initial?.index ?? 0, count));
  const { contentWidth, requestWidth, onLayout: onFitLayout } = useFitWidth(styles.gutter * 2, zoom);
  const [viewport, setViewport] = useState(0);
  const sizesKey = JSON.stringify(pageSizes);
  const layout = useMemo(() => layoutPages(pageSizes, contentWidth), [sizesKey, contentWidth]);
  // The column of pages is on screen: laid out, and not replaced by the page text or the page map.
  const scrolling = contentWidth > 0 && viewport > 0 && layout.count > 0 && !textMode && !pageMap;
  const [view, setView] = useState<PageRange | null>(null);
  const scrollY = useRef(0);
  // A jump keeps its page active until the reader scrolls: a short page, or one near the end, may
  // never reach the middle of the viewport.
  const pinned = useRef<{ index: number; y: number } | null>(null);
  const pendingJump = useRef<{ index: number; box?: SearchBox } | null>(null);

  const contentHeight = (scale: number) => layout.height * scale + styles.gutter * 2 + styles.bottomInset;
  // `y` is where the column will be scrolled once it has its new size. Pages are tracked from there
  // at once, so the ones the zoom lands on are the ones mounted and asked for.
  const applyZoom = (next: number, y?: number) => {
    pinned.current = null;
    if (y !== undefined) scrollY.current = clampOffset(y, contentHeight(next), viewport);
    setZoom(next);
  };
  const { zoomTo, frameProps, outerProps, panProps, bodyProps } = usePinchZoom(zoom, applyZoom, scrolling, styles.gutter);

  const track = (y: number, byReader: boolean) => {
    scrollY.current = y;
    const offset = y - styles.gutter;
    const range = visiblePages(layout, zoom, offset, viewport);
    setView((shown) => (sameRange(shown, range) ? shown : range));
    if (byReader) pinned.current = null;
    setActive(pinned.current?.index ?? activePage(layout, zoom, offset, viewport));
  };

  const scrollTo = (y: number, x?: number) => {
    const target = clampOffset(y, contentHeight(zoom), viewport);
    scrollSoon(() => {
      outerProps.ref.current?.scrollTo({ y: target, animated: false });
      if (x !== undefined) panProps.ref.current?.scrollTo({ x, animated: false });
    });
    return target;
  };

  // Shows the page from its top, or with `box` (a find match) in view.
  const jumpTo = (index: number, box?: SearchBox) => {
    const target = clampIndex(index, layout.count);
    setActive(target);
    if (!scrolling) {
      pendingJump.current = { index: target, box };
      return;
    }
    const height = pageHeight(layout, target) * zoom;
    const y = scrollTo(
      pageTop(layout, zoom, target) + (box ? styles.gutter + box.y * height - viewport * MATCH_VIEWPORT_SHARE : 0),
      box && zoom > 1 ? Math.max(0, box.x * layout.width * zoom - styles.gutter) : undefined,
    );
    pinned.current = { index: target, y };
    track(y, false);
  };

  // The column mounts scrolled to the top: after the first layout, and after the page text or the
  // page map. Take it to the page the reader is on.
  useEffect(() => {
    if (!scrolling) return;
    const pending = pendingJump.current ?? { index: active };
    pendingJump.current = null;
    jumpTo(pending.index, pending.box);
  }, [scrolling]);
  useEffect(() => {
    if (textMode) outerProps.ref.current?.scrollTo({ y: 0, animated: false });
  }, [textMode, active]);

  // A new width moves every page: keep the point of the document that was at the top.
  const laidOut = useRef(layout);
  useEffect(() => {
    const before = laidOut.current;
    laidOut.current = layout;
    if (!scrolling) return;
    if (before.width > 0 && before.width !== layout.width && before.count === layout.count) {
      const y = scrollTo(offsetOf(layout, zoom, anchorAt(before, zoom, scrollY.current - styles.gutter)) + styles.gutter);
      if (pinned.current) pinned.current.y = y;
      return track(y, false);
    }
    track(scrollY.current, false);
  }, [layout, zoom, viewport]);

  useEffect(() => {
    if (navigation?.target.type !== "page") return;
    const box = navigation.boxes?.[0];
    setSearchText(!box);
    jumpTo(navigation.target.index, box);
  }, [navigation]);

  useEffect(() => { onActivePage?.(active); }, [active, onActivePage]);
  useEffect(() => { onPositionChange?.({ type: "page", index: active, zoom, text: showText, zooms: { [layoutName]: zoom } }); }, [active, zoom, showText, layoutName, onPositionChange]);

  const [loader, setLoader] = useState<PageLoader<PageImage> | null>(null);
  const [, refresh] = useReducer((tick: number) => tick + 1, 0);
  const request = useRef(fetchPage);
  request.current = fetchPage;
  const unlock = useRef(password);
  unlock.current = password;
  useEffect(() => {
    const created = createPageLoader<PageImage>({
      fetch: async (index, width, prefetch) => pageImage(await request.current({ workspaceId, path, password: unlock.current, index, maxWidth: width, ...(prefetch ? { prefetch } : {}) })),
      release: (image) => { if (image.revocable) revokeMediaUrl(image.uri); },
      onChange: refresh,
    });
    setLoader(created);
    return () => created.dispose();
  }, [workspaceId, path]);
  // A rewritten file keeps showing its pages while the new ones load.
  useEffect(() => loader?.reload(), [loader, revision, password]);
  useEffect(() => {
    if (!loader || !scrolling || !view || requestWidth === null) return;
    loader.want({ width: requestWidth, visible: nearestFirst(view, active), prefetch: prefetchOrder(view, layout.count), keep: widenRange(view, KEEP_PAGES, layout.count) });
  }, [loader, scrolling, view, requestWidth, active, layout.count]);

  const pageText = useQuery({
    queryKey: textQueryKey(workspaceId, path, revision, active),
    queryFn: () => fetchText({ workspaceId, path, password, index: active }),
    enabled: textMode && count > 0,
    placeholderData: (previous) => previous,
    staleTime: Infinity,
    retry: retryPage,
  });
  const shownText = pageText.data?.index === active ? pageText.data : undefined;
  const copyable = shownText && shownText.text.trim() !== "" ? shownText.text : null;
  const copyPageText = () => {
    if (copyable === null) return;
    copyText(copyable).then(
      () => toast.show("Page text copied"),
      () => toast.error("Could not copy the page text"),
    );
  };

  if (pageMap && count > 0) {
    return <PageMap workspaceId={workspaceId} path={path} password={password} revision={revision} count={count} active={active} compact={pageMap.compact}
      theme={theme} styles={styles} onClose={pageMap.onClose} onOpen={(target) => { jumpTo(target); pageMap.onClose(); }} />;
  }

  const mounted = scrolling && view ? widenRange(view, OVERSCAN_PAGES, layout.count) : null;
  const pages = mounted ? Array.from({ length: mounted.last - mounted.first + 1 }, (_, i) => mounted.first + i) : [];
  const showPage = (index: number) => loader?.shown(index);
  const retryPageImage = (index: number) => loader?.retry(index);

  return (
    <View style={styles.screen}>
      {count > 0 ? (
        <View style={[styles.toolbar, styles.compact ? { flexWrap: "wrap", rowGap: 4 } : null]}>
          <PageNavigation active={active} count={count} theme={theme} styles={styles} onChange={(index) => jumpTo(index)} />
          <View style={styles.toolbarSpacer} />
          <View style={{ width: 16, alignItems: "center" }}>
            {(textMode ? pageText.isFetching : loader?.busy()) ? <ActivityIndicator size="small" color={theme.colors.foregroundMuted} /> : null}
          </View>
          {/* Phones drop Reset to keep 44 pt targets on one row; Fit and the page map cover it. */}
          {styles.compact ? null : <ToolbarButton theme={theme} styles={styles} icon="RotateCcw" accessibilityLabel="Reset reading position"
            onPress={() => { applyZoom(1); setShowText(false); setSearchText(false); jumpTo(0); }} />}
          <ToolbarButton theme={theme} styles={styles} icon="FileText" accessibilityLabel={textMode ? "Show page image" : "Show page text"} variant="toggle" selected={textMode}
            onPress={() => { setShowText(!textMode); setSearchText(false); }} />
          <ZoomGroup styles={styles}>
            {textMode ? (
              <ToolbarButton theme={theme} styles={styles} icon="Copy" accessibilityLabel="Copy page text" disabled={copyable === null} onPress={copyPageText} />
            ) : (
              // The buttons zoom about the top of the viewport, so the lines being read stay put.
              <ZoomButtons zoom={zoom} enabled={scrolling} theme={theme} styles={styles} onZoom={(next) => zoomTo(next, { x: 0, y: -styles.gutter })} />
            )}
          </ZoomGroup>
        </View>
      ) : null}
      <View {...frameProps}>
        <ScrollView
          {...outerProps}
          style={{ flex: 1 }}
          contentContainerStyle={{ padding: styles.gutter, paddingBottom: styles.gutter + styles.bottomInset, flexGrow: 1 }}
          onLayout={(event: LayoutChangeEvent) => {
            onFitLayout(event);
            setViewport(event.nativeEvent.layout.height);
          }}
          onScroll={(event: NativeSyntheticEvent<NativeScrollEvent>) => {
            outerProps.onScroll(event);
            if (!scrolling) return;
            const y = event.nativeEvent.contentOffset.y;
            track(y, pinned.current === null || Math.abs(y - pinned.current.y) > 2);
          }}
          onContentSizeChange={(width: number, height: number) => {
            outerProps.onContentSizeChange(width, height);
            // The jump made as the column mounted can precede its content's size.
            const pin = pinned.current;
            if (scrolling && pin && Math.abs(scrollY.current - pin.y) > 2) outerProps.ref.current?.scrollTo({ y: pin.y, animated: false });
          }}
        >
          {count === 0 ? (
            <Text style={[styles.muted, { textAlign: "center" }]}>This document has no pages</Text>
          ) : textMode ? (
            pageText.error && !shownText ? (
              <ErrorState theme={theme} styles={styles} error={pageText.error} onRetry={() => void pageText.refetch()} />
            ) : !shownText ? (
              <LoadingState theme={theme} styles={styles} />
            ) : (
              <PageText page={shownText} width={contentWidth} styles={styles} theme={theme} query={navigation?.query}
                active={navigation?.target.type === "page" && navigation.target.index === active ? navigation : undefined}
                onReveal={(y) => outerProps.ref.current?.scrollTo({ y: Math.max(0, y - styles.gutter * 2), animated: true })} />
            )
          ) : !scrolling ? (
            <LoadingState theme={theme} styles={styles} />
          ) : (
            <ScrollView {...panProps} horizontal showsHorizontalScrollIndicator={zoom > 1}>
              <View {...bodyProps} style={[{ width: layout.width * zoom, height: layout.height * zoom }, bodyProps.style]}>
                {pages.map((index) => {
                  const state = loader?.get(index);
                  return (
                    <PdfPage key={index} index={index} top={pageTop(layout, zoom, index)} width={layout.width * zoom} height={pageHeight(layout, index) * zoom}
                      uri={state?.image?.value.uri} previousUri={state?.previous?.uri} error={state?.error ?? null}
                      highlights={pageHighlights(searchMatches ?? [], index, navigation ?? null)} theme={theme} styles={styles} onShown={showPage} onRetry={retryPageImage} />
                  );
                })}
              </View>
            </ScrollView>
          )}
        </ScrollView>
      </View>
    </View>
  );
}

const sameHighlights = (a: readonly PageHighlight[], b: readonly PageHighlight[]) =>
  a.length === b.length && a.every((highlight, i) => highlight.boxes === b[i].boxes && highlight.selected === b[i].selected);

// One page's box, at its place in the column. A sharper image is drawn over the one it replaces, which
// stays until the new one has loaded.
const PdfPage = memo(function PdfPage({ index, top, width, height, uri, previousUri, error, highlights, theme, styles, onShown, onRetry }: {
  index: number;
  top: number;
  width: number;
  height: number;
  uri?: string;
  previousUri?: string;
  error: unknown;
  highlights: PageHighlight[];
  theme: PluginTheme;
  styles: Styles;
  onShown(index: number): void;
  onRetry(index: number): void;
}) {
  const fill = { position: "absolute", left: 0, top: 0, width, height } as const;
  return (
    <View style={{ position: "absolute", left: 0, top, width, height, backgroundColor: PAGE_PAPER }}>
      {previousUri ? <Image key={previousUri} source={{ uri: previousUri }} style={fill} resizeMode="stretch" /> : null}
      {uri ? (
        <Image key={uri} source={{ uri }} style={fill} resizeMode="stretch" accessibilityLabel={`Page ${index + 1}`} onLoad={() => onShown(index)} onError={() => onShown(index)} />
      ) : error ? (
        <ErrorState theme={theme} styles={styles} error={error} onRetry={() => onRetry(index)} />
      ) : (
        <View style={[fill, { alignItems: "center", justifyContent: "center" }]} accessibilityLabel={`Loading page ${index + 1}`}>
          <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
        </View>
      )}
      {highlights.map((highlight, match) =>
        highlight.boxes.map((box, line) => (
          <View
            key={`${match}-${line}`}
            pointerEvents="none"
            accessibilityLabel={highlight.selected ? "Current match on page" : "Match on page"}
            style={{
              position: "absolute",
              left: box.x * width,
              top: box.y * height,
              width: box.width * width,
              height: box.height * height,
              backgroundColor: theme.colors.accent,
              opacity: highlight.selected ? 0.45 : 0.28,
            }}
          />
        )),
      )}
      {/* The current match also gets a solid outline, so it stands out from the other matches. */}
      {highlights.filter((highlight) => highlight.selected).map((highlight, match) =>
        highlight.boxes.map((box, line) => (
          <View key={`current-${match}-${line}`} pointerEvents="none" style={{
            position: "absolute",
            left: box.x * width - 2,
            top: box.y * height - 2,
            width: box.width * width + 4,
            height: box.height * height + 4,
            borderWidth: 2,
            borderRadius: 2,
            borderColor: theme.colors.accent,
          }} />
        )),
      )}
      <View pointerEvents="none" style={[fill, { borderWidth: 1, borderColor: theme.colors.border }]} />
    </View>
  );
}, (before, after) =>
  before.top === after.top && before.width === after.width && before.height === after.height && before.uri === after.uri && before.previousUri === after.previousUri &&
  before.error === after.error && before.theme === after.theme && before.styles === after.styles && sameHighlights(before.highlights, after.highlights));

// The text is split at the line holding the selected match, so its offset can be measured
// and scrolled into view; nested Text spans report no layout of their own.
function PageText({ page, width, styles, theme, query, active, onReveal }: {
  page: DocTextOutput; width: number; styles: Styles; theme: PluginTheme; query?: string; active?: SearchNavigation; onReveal(y: number): void;
}) {
  const note = pageTextNote(page);
  const start = active && active.start < page.text.length ? active.start : undefined;
  const lineStart = start === undefined ? page.text.length : page.text.lastIndexOf("\n", start) + 1;
  const offsets = useRef({ root: 0, body: 0 });
  const revealed = useRef(-1);
  const reveal = (y: number) => {
    if (!active || revealed.current === active.serial) return;
    revealed.current = active.serial;
    onReveal(offsets.current.root + offsets.current.body + y);
  };
  return (
    <View style={{ gap: 12, maxWidth: width }} onLayout={(event) => { offsets.current.root = event.nativeEvent.layout.y; }}>
      {note ? <Text style={styles.muted}>{note}</Text> : null}
      {page.text.trim() === "" ? null : (
        <View onLayout={(event) => { offsets.current.body = event.nativeEvent.layout.y; }}>
          {lineStart > 0 ? (
            <Text style={styles.content} selectable>
              <Highlight text={page.text.slice(0, lineStart)} query={query} theme={theme} />
            </Text>
          ) : null}
          {start !== undefined ? (
            <Text key={active!.serial} style={styles.content} selectable onLayout={(event) => reveal(event.nativeEvent.layout.y)}>
              <Highlight text={page.text.slice(lineStart)} query={query} theme={theme} active={start - lineStart} />
            </Text>
          ) : null}
        </View>
      )}
    </View>
  );
}
