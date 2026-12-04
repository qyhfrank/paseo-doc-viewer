import type { SearchNavigation } from "../shared/search";
import { activeInPart, Highlight } from "./highlight";
import { layoutClass, zoomFor, type ViewerPosition } from "../shared/viewer-state";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { memo, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Image, type ImageStyle, type LayoutChangeEvent, Platform, ScrollView, Text, View } from "react-native";
import { docPageRpc, mediaChunkRpc, type DocPageOutput } from "../shared/rpc";
import { type ImageAnimation, animationFormat, loadAnimation } from "./animation";
import {
  clampIndex,
  fitSize,
  imageFitWidth,
  omittedImagesNote,
  pageRequests,
  retryPage,
  stripItems,
  zoomedText,
} from "./paging";
import { animationQueryKey, pageQueryKey } from "./queries";
import { ErrorState, LoadingState, type Styles, ToolbarButton } from "./ui";
import { useFitWidth } from "./use-fit-width";
import { usePinchZoom } from "./use-pinch-zoom";
import { NATIVE_MEDIA_REQUEST_BYTES, MEDIA_REQUEST_BYTES } from "./media";
import { TransferState } from "./transfer-state";
import { ZoomButtons, ZoomGroup } from "./zoom-controls";

type EncodedImage = Extract<DocPageOutput, { kind: "pptx" }>["images"][number];

export interface PageViewerProps {
  navigation?: SearchNavigation | null;
  initialPosition?: ViewerPosition | null;
  onPositionChange?: (position: ViewerPosition) => void;
  workspaceId: string;
  path: string;
  revision: string;
  kind: "pptx" | "image";
  count: number;
  animation?: ImageAnimation;
  theme: PluginTheme;
  styles: Styles;
  onActivePage?: (index: number) => void;
}

const NOUN = { pptx: "Slide", image: "Image" } as const;
const IMAGE_LABEL_SPACE = 28;

function dataUri(image: EncodedImage): string {
  return `data:${image.mimeType};base64,${image.data}`;
}

// One slide or one image at a time. PDFs read in PdfReader.
export function PageViewer({ workspaceId, path, revision, kind, count, animation, theme, styles, initialPosition, onPositionChange, navigation, onActivePage }: PageViewerProps) {
  const fetchPage = useRpc(docPageRpc);
  const fetchChunk = useRpc(mediaChunkRpc);
  const queryClient = useQueryClient();
  const initial = initialPosition?.type === "page" ? initialPosition : null;
  const [index, setIndex] = useState(initial?.index ?? 0);
  const layout = layoutClass(styles.compact);
  const [zoom, setZoom] = useState(initial ? zoomFor(initial, layout) : 1);
  useEffect(() => {
    if (navigation?.target.type === "page") setIndex(navigation.target.index);
  }, [navigation]);
  const { contentWidth, contentHeight, requestWidth, onLayout } = useFitWidth(styles.gutter * 2, kind === "pptx" ? 1 : zoom);

  const active = clampIndex(index, count);
  const requests = pageRequests(active, count);

  useEffect(() => { onActivePage?.(active); }, [active, onActivePage]);
  useEffect(() => { onPositionChange?.({ type: "page", index: active, zoom, text: false, zooms: { [layout]: zoom } }); }, [active, zoom, layout, onPositionChange]);

  useEffect(() => {
    if (active !== index) setIndex(active);
  }, [active, index]);

  const pageKey = (target: number) => pageQueryKey(workspaceId, path, revision, target, requestWidth);
  const page = useQuery({
    queryKey: pageKey(active),
    queryFn: () => fetchPage({ workspaceId, path, index: active, maxWidth: requestWidth ?? undefined }),
    enabled: requestWidth !== null && requests.current !== null,
    placeholderData: (previous) => previous,
    staleTime: Infinity,
    retry: retryPage,
  });

  const animationMimeType = animation ? animationFormat(Platform.OS, animation.mimeType) : null;
  const [animationRequested, setAnimationRequested] = useState(true);
  const [animationProgress, setAnimationProgress] = useState({ loaded: 0, size: animation?.size ?? 0 });
  useEffect(() => { setAnimationRequested(true); setAnimationProgress({ loaded: 0, size: animation?.size ?? 0 }); }, [revision]);
  const motion = useQuery({
    queryKey: animationQueryKey(workspaceId, path, revision),
    queryFn: ({ signal }) => loadAnimation((range) => fetchChunk({ workspaceId, path, ...range, mimeType: animationMimeType ?? undefined }), revision, {
      signal,
      chunkBytes: Platform.OS === "web" ? MEDIA_REQUEST_BYTES : NATIVE_MEDIA_REQUEST_BYTES,
      onProgress: (progress) => { if (!signal.aborted) setAnimationProgress(progress); },
    }),
    enabled: animationMimeType !== null && animationRequested,
    staleTime: Infinity,
    retry: false,
  });

  useEffect(() => {
    const next = requests.prefetch;
    if (requestWidth === null || next === null) return;
    void queryClient.prefetchQuery({
      queryKey: pageKey(next),
      queryFn: () => fetchPage({ workspaceId, path, index: next, maxWidth: requestWidth }),
      staleTime: Infinity,
      retry: retryPage,
    });
  }, [queryClient, fetchPage, workspaceId, path, revision, requests.prefetch, requestWidth]);

  const noun = NOUN[kind];
  const paged = count > 1;
  const zoomable = page.data?.kind !== "pptx" || page.data.images.length + page.data.texts.length > 0;
  const { zoomTo, frameProps, outerProps, panProps, bodyProps } = usePinchZoom(zoom, setZoom, zoomable && page.data !== undefined, styles.gutter);

  return (
    <View style={styles.screen}>
      {count > 0 ? (
        <View style={[styles.toolbar, styles.compact ? { flexWrap: "wrap", rowGap: 4 } : null]}>
          {paged ? <PageStrip active={active} count={count} noun={noun} theme={theme} styles={styles} onChange={setIndex} /> : null}
          <View style={styles.toolbarSpacer} />
          <View style={{ width: 16, alignItems: "center" }}>
            {page.isFetching ? <ActivityIndicator size="small" color={theme.colors.foregroundMuted} /> : null}
          </View>
          {/* Phones drop Reset to keep 44 pt targets on one row; Fit covers it. */}
          {styles.compact ? null : <ToolbarButton theme={theme} styles={styles} icon="RotateCcw" accessibilityLabel="Reset reading position"
            onPress={() => { setIndex(0); setZoom(1); }} />}
          <ZoomGroup styles={styles}>
            <ZoomButtons zoom={zoom} enabled={zoomable} theme={theme} styles={styles} onZoom={zoomTo} />
          </ZoomGroup>
        </View>
      ) : null}
      {animationMimeType && motion.isFetching ? <TransferState compact theme={theme} styles={styles} title="Loading animation"
        loaded={animationProgress.loaded} size={animationProgress.size}
        onCancel={() => {
          setAnimationRequested(false);
          void queryClient.cancelQueries({ queryKey: animationQueryKey(workspaceId, path, revision) });
        }} /> : null}
      {animationMimeType && !motion.isFetching && !motion.data && (!animationRequested || motion.error) ? <View style={{ padding: styles.gutter, gap: 4 }}>
        {motion.error ? <Text style={styles.danger} accessibilityRole="alert">Could not load the animation. The first frame is still available.</Text> : null}
        <ToolbarButton theme={theme} styles={styles} label="Load animation" onPress={() => {
          if (animationRequested) void motion.refetch();
          else setAnimationRequested(true);
        }} />
      </View> : null}
      <View {...frameProps}>
        <ScrollView {...outerProps} style={{ flex: 1 }} contentContainerStyle={{ padding: styles.gutter, paddingBottom: styles.gutter + styles.bottomInset, flexGrow: 1 }} onLayout={onLayout}>
          {count === 0 ? (
            <Text style={[styles.muted, { textAlign: "center" }]}>This document has no {noun.toLowerCase()}s</Text>
          ) : page.error && !page.data ? (
            <ErrorState theme={theme} styles={styles} error={page.error} onRetry={() => void page.refetch()} />
          ) : !page.data ? (
            <LoadingState theme={theme} styles={styles} />
          ) : (
            <ScrollView {...panProps} horizontal showsHorizontalScrollIndicator={zoom > 1}>
              <View {...bodyProps}>
                <PageBody page={page.data} animationUri={motion.data} contentWidth={contentWidth} contentHeight={contentHeight} zoom={zoom} theme={theme} styles={styles} query={navigation?.query}
                  active={navigation?.target.type === "page" && navigation.target.index === active ? navigation.start : undefined} />
              </View>
            </ScrollView>
          )}
        </ScrollView>
      </View>
    </View>
  );
}

// Phones show `< n / N >`. Wider layouts keep the page chips between previous and next, and scroll the
// current chip into view.
function PageStrip({ active, count, noun, theme, styles, onChange }: {
  active: number; count: number; noun: string; theme: PluginTheme; styles: Styles; onChange(index: number): void;
}) {
  const strip = useRef<ScrollView>(null);
  const offsets = useRef(new Map<number, number>());
  const reveal = (x: number | undefined) => { if (x !== undefined) strip.current?.scrollTo({ x: Math.max(0, x - 48), animated: true }); };
  useEffect(() => { reveal(offsets.current.get(active)); }, [active]);
  const label = `${active + 1} / ${count}`;
  const lower = noun.toLowerCase();
  const previous = <ToolbarButton theme={theme} styles={styles} icon="ChevronLeft" accessibilityLabel={`Previous ${lower}`} disabled={active === 0} onPress={() => onChange(active - 1)} />;
  const next = <ToolbarButton theme={theme} styles={styles} icon="ChevronRight" accessibilityLabel={`Next ${lower}`} disabled={active >= count - 1} onPress={() => onChange(active + 1)} />;
  if (styles.compact) {
    return (
      <View style={[styles.toolbarGroup, { gap: 4 }]}>
        {previous}
        <View style={{ minWidth: 44, alignItems: "center" }}><Text style={[styles.label, { color: theme.colors.foreground }]}>{label}</Text></View>
        {next}
      </View>
    );
  }
  return (
    <>
      <View style={[styles.toolbarGroup, { flexShrink: 1, minWidth: 0, gap: 4 }]}>
        {previous}
        <ScrollView ref={strip} horizontal showsHorizontalScrollIndicator={false} style={{ flexShrink: 1 }} contentContainerStyle={{ gap: 4, alignItems: "center" }}>
          {stripItems(active, count).map((item) =>
            item.type === "gap" ? (
              <Text key={`gap-${item.after}`} style={styles.label}>
                ...
              </Text>
            ) : (
              <View key={item.index} onLayout={(event: LayoutChangeEvent) => {
                offsets.current.set(item.index, event.nativeEvent.layout.x);
                if (item.index === active) reveal(event.nativeEvent.layout.x);
              }}>
                <ToolbarButton theme={theme} styles={styles} label={String(item.index + 1)} accessibilityLabel={`${noun} ${item.index + 1}`}
                  variant="toggle" selected={item.index === active} onPress={() => onChange(item.index)} />
              </View>
            ),
          )}
        </ScrollView>
        {next}
      </View>
      <Text style={styles.label}>{label}</Text>
    </>
  );
}

const PageBody = memo(function PageBody({
  page,
  animationUri,
  contentWidth,
  contentHeight,
  zoom,
  theme,
  styles,
  query,
  active,
}: {
  page: DocPageOutput;
  animationUri?: string;
  contentWidth: number;
  contentHeight: number;
  zoom: number;
  theme: PluginTheme;
  styles: Styles;
  query?: string;
  active?: number;
}) {
  const zoomed = (width: number) => Math.round(width * zoom);
  if (page.kind === "pptx") {
    const omitted = omittedImagesNote(page.omittedImages);
    const widths = page.images.map((image) => zoomed(Math.min(contentWidth, image.width)));
    const textStyle = zoomedText(styles.content, contentWidth, zoom);
    return (
      <View style={{ gap: 16 * zoom, width: Math.max(contentWidth, textStyle.maxWidth, ...widths) }}>
        {page.texts.length === 0 && page.images.length === 0 ? (
          <Text style={styles.muted}>This slide has no text or images</Text>
        ) : null}
        {page.texts.map((text, position) => (
          <Text
            key={`text-${position}`}
            style={[styles.content, textStyle, position === 0 ? { fontWeight: "500" } : null]}
            selectable
          >
            <Highlight text={text} query={query} theme={theme} active={activeInPart(page.texts, position, active)} />
          </Text>
        ))}
        {page.images.map((image, position) => (
          <FittedImage
            key={`image-${position}`}
            image={image}
            width={widths[position]!}
            label={`Slide ${page.index + 1} image ${position + 1}`}
          />
        ))}
        {omitted ? <Text style={styles.muted}>{omitted}</Text> : null}
      </View>
    );
  }
  const source = { width: page.sourceWidth, height: page.sourceHeight };
  const width = zoomed(imageFitWidth({ panelWidth: contentWidth, panelHeight: contentHeight - IMAGE_LABEL_SPACE - styles.bottomInset, source }));
  return (
    <View style={{ alignItems: "center", gap: 8, width: Math.max(contentWidth, width) }}>
      <FittedImage image={page.image} uri={animationUri} width={width} label="Image" />
      <Text style={[styles.label, { color: theme.colors.foregroundMuted }]}>
        {page.sourceWidth} x {page.sourceHeight}
      </Text>
    </View>
  );
});

function FittedImage({
  image,
  uri,
  width,
  label,
  style,
}: {
  image: EncodedImage;
  uri?: string;
  width: number;
  label: string;
  style?: ImageStyle;
}) {
  const size = fitSize(width, image);
  if (size.width === 0) return null;
  return <Image source={{ uri: uri ?? dataUri(image) }} style={[size, style]} resizeMode="contain" accessibilityLabel={label} />;
}
