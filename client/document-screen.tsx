import type { SearchMatch, SearchNavigation } from "../shared/search";
import { FindPanel } from "./find-panel";
import { FindScope } from "./web";
import { DownloadOriginal } from "./download-original";
import { type PluginOpenScreenInput, type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { docLocateRpc, docOpenRpc, type DocOpenOutput } from "../shared/rpc";
import { BlocksViewer } from "./blocks-viewer";
import { originalReachable } from "./format";
import { PageViewer } from "./page-viewer";
import { PdfReader } from "./pdf-reader";
import { passwordPrompt } from "./password";
import { PasswordPrompt } from "./password-prompt";
import { documentQueryOptions } from "./queries";
import { SheetViewer } from "./sheet-viewer";
import { ErrorState, LoadingState, makeStyles, MessageState, StatusPill, type Styles, ToolbarButton } from "./ui";
import { useBottomInset } from "./use-bottom-inset";
import { useViewerPosition } from "./use-viewer-position";
import { useOpenedMark, useViewerMarks, useViewerStateHost } from "./use-viewer-marks";
import { type DocumentReview, reviewStatus } from "./review";
import { MediaViewer } from "./media-viewer";
import { kindForPath } from "../shared/kinds";
import { hostOpensFiles, openHostScreen } from "./host-client";
import { documentScreen } from "./recent";
import { parseSiblings, type SiblingPosition, siblingPosition } from "./siblings";
import { emptyNotePage, reviewDrafts, reviewScope, reviewUnit, useReviewDraft } from "./review-draft";
import { NoteComposer, reviewScreen, useRestoredReviewToast } from "./review-note";
import { OpenChooser } from "./open-chooser";
import { ViewerStateHost } from "./viewer-state-outbox";

// The Documents panel, a Paseo file tab and the standalone screen pass their own opener, so stepping
// stays where the reader is. `phone` is the host's layout; the panel passes a compact layout for its
// narrow widths too. A Paseo file tab passes `chooser={false}`: Paseo opened the file, so how documents
// open does not apply, and neither does it on a host with openFile, whose Open location places tabs.
// A file tab names the file by `absolutePath`, its path on the host; doc.open answers with the workspace
// path. `besideChat` adds Show beside chat to the toolbar.
export function DocumentScreen({ host, theme, layout, params, absolutePath, openDocument: open = openHostScreen, phone = layout.compact, chooser = true, besideChat }: Pick<PluginScreenProps, "host" | "theme" | "layout" | "params"> & {
  absolutePath?: string;
  openDocument?: (input: PluginOpenScreenInput) => void;
  phone?: boolean;
  chooser?: boolean;
  besideChat?: () => void;
}) {
  const { ref, onLayout, bottomInset } = useBottomInset();
  const styles = useMemo(() => makeStyles(theme, layout.compact, bottomInset, phone), [theme, layout.compact, bottomInset, phone]);
  const workspaceId = params.workspaceId ?? "";
  const source = absolutePath ?? params.path ?? "";
  const documentKey = `${host?.id ?? "default"}\0${workspaceId}\0${source}`;
  useViewerStateHost(host?.id);
  const [unlock, setUnlock] = useState<{ documentKey: string; password: string; attempt: number } | null>(null);
  const unlocked = unlock?.documentKey === documentKey ? unlock : null;
  const password = unlocked?.password;
  const openDocument = useRpc(docOpenRpc);
  const opened = useQuery({
    ...documentQueryOptions(workspaceId, source, unlocked?.attempt ?? 0),
    queryFn: () => openDocument(absolutePath === undefined ? { workspaceId, path: source, password } : { workspaceId, absolutePath, password }),
    retry: false,
  });
  // A file tab's document that did not open still offers its original, which is read by workspace path.
  const locate = useRpc(docLocateRpc);
  const located = useQuery({
    queryKey: ["doc.locate", workspaceId, absolutePath],
    queryFn: () => locate({ workspaceId, absolutePath: absolutePath ?? "" }),
    enabled: absolutePath !== undefined && opened.error !== null && !opened.data,
    retry: false,
    staleTime: Infinity,
  });
  const path = opened.data?.path ?? params.path ?? located.data?.path ?? "";
  const siblings = useMemo(() => parseSiblings(params.siblings), [params.siblings]);
  const position = siblingPosition(siblings, path);
  const stepper = position && siblings ? (
    <SiblingStepper position={position} theme={theme} styles={styles} onOpen={(next) => open(documentScreen(workspaceId, next, siblings))} />
  ) : null;
  const prompt = passwordPrompt(opened.error);
  const checking = unlocked !== null && opened.status === "pending";
  // A renamed or deleted file must not keep showing its cached pages.
  const gone = opened.error !== null && !originalReachable(opened.error);
  // The original stays downloadable when the preview cannot open.
  const download = workspaceId && path && kindForPath(path) ? <DownloadOriginal key={documentKey} workspaceId={workspaceId} path={path} theme={theme} styles={styles} standalone /> : null;

  let body: ReactNode;
  if (!workspaceId || !source) {
    body = (
      <View style={styles.screen}>
        <MessageState theme={theme} styles={styles} icon="FileX" title="No document selected" />
      </View>
    );
  } else if (!opened.data && (prompt || checking)) {
    body = (
      <View style={styles.screen}>
        {stepper ? <View style={styles.toolbar}>{stepper}</View> : null}
        <PasswordPrompt
          theme={theme}
          styles={styles}
          compact={layout.compact}
          incorrect={prompt?.incorrect ?? false}
          busy={checking}
          onSubmit={(value) => setUnlock({ documentKey, password: value, attempt: (unlocked?.attempt ?? 0) + 1 })}
        >
          {download}
        </PasswordPrompt>
      </View>
    );
  } else if (!opened.data || gone) {
    body = (
      <View style={styles.screen}>
        {stepper ? <View style={styles.toolbar}>{stepper}</View> : null}
        {opened.error ? (
          <ErrorState theme={theme} styles={styles} error={opened.error} onRetry={() => void opened.refetch()}>
            {originalReachable(opened.error) ? download : null}
          </ErrorState>
        ) : (
          <LoadingState theme={theme} styles={styles} />
        )}
      </View>
    );
  } else {
    body = (
      <ViewerStateHost.Provider value={host?.id}>
        <DocumentBody key={documentKey} document={opened.data} saved={opened.isFetchedAfterMount ? opened.data.saved : undefined}
          workspaceId={workspaceId} path={path} password={password} compact={layout.compact}
          reviewScope={reviewScope(host?.id, workspaceId)} stepper={stepper} besideChat={besideChat} theme={theme} styles={styles} />
      </ViewerStateHost.Provider>
    );
  }
  return (
    <View ref={ref} onLayout={onLayout} style={{ flex: 1 }}>
      {phone || !chooser || hostOpensFiles() ? null : <OpenChooser theme={theme} styles={styles} />}
      {body}
    </View>
  );
}

function ViewerContent({
  document,
  saved,
  workspaceId,
  path,
  password,
  theme,
  styles,
  navigation,
  searchMatches,
  pageMap,
  onActivePage,
}: {
  navigation?: SearchNavigation | null;
  searchMatches?: SearchMatch[];
  pageMap?: { compact: boolean; onClose(): void } | null;
  compact: boolean;
  onActivePage?: (index: number) => void;
  document: DocOpenOutput;
  // The reading position a fresh doc.open returned; undefined while only an earlier answer is at hand.
  saved: DocOpenOutput["saved"];
  workspaceId: string;
  path: string;
  password?: string;
  theme: PluginScreenProps["theme"];
  styles: Styles;
}) {
  const hostId = useContext(ViewerStateHost);
  const position = useViewerPosition(workspaceId, path, saved, hostId, document.saved);
  const remembers = ["pdf", "pptx", "image-raster", "image-decoded", "xlsx", "csv", "jsonl", "parquet"].includes(document.kind);
  if (remembers && !position.ready) return <LoadingState theme={theme} styles={styles} />;
  const common = { workspaceId, path, revision: document.revision, theme, styles, navigation };
  const remembered = { initialPosition: position.initial, onPositionChange: position.save };
  const key = `${workspaceId}\0${path}`;
  switch (document.kind) {
    case "pdf":
      return <PdfReader key={key} {...common} {...remembered} count={document.pageCount} pageSizes={document.pageSizes} password={password} searchMatches={searchMatches} pageMap={pageMap} onActivePage={onActivePage} />;
    case "pptx":
      return <PageViewer key={key} {...common} {...remembered} kind="pptx" count={document.slideCount} onActivePage={onActivePage} />;
    case "image-raster":
    case "image-decoded":
      return <PageViewer key={key} {...common} {...remembered} kind="image" count={1} animation={document.animation} />;
    case "docx":
      return <BlocksViewer key={key} {...common} />;
    case "xlsx":
    case "csv":
    case "jsonl":
    case "parquet":
      return <SheetViewer key={key} {...common} {...remembered} kind={document.kind} sheets={document.sheets} />;
    case "video":
    case "audio":
      return <MediaViewer key={key} {...common} kind={document.kind} mimeType={document.mimeType} size={document.size} />;
  }
}

function DocumentBody({ reviewScope: scope, stepper, besideChat, ...props }: Parameters<typeof ViewerContent>[0] & { reviewScope: string; stepper: ReactNode; besideChat?: () => void }) {
  const unit = props.document.kind === "pptx" ? "slide" : "page";
  const noteCount = props.document.kind === "pptx" ? props.document.slideCount : props.document.kind === "pdf" ? props.document.pageCount : 0;
  const [finding, setFinding] = useState(false);
  // A note being typed when the viewer was unmounted (for example by a workspace switch) reopens.
  const [notePage, setNotePage] = useState<number | null>(() => {
    const kept = reviewDrafts.composing(scope, props.path);
    // A rewrite can remove this page or slide. Its draft still belongs to the original revision.
    return kept && reviewUnit(kept) === unit && (props.document.kind === "pdf" || props.document.kind === "pptx") ? kept.page : null;
  });
  const shownRevision = useRef(props.document.revision);
  const { draft, hydrated } = useReviewDraft(scope);
  useRestoredReviewToast(scope, hydrated);
  useEffect(() => {
    if (!hydrated || (props.document.kind !== "pdf" && props.document.kind !== "pptx")) return;
    const kept = reviewDrafts.composing(scope, props.path);
    if (kept && reviewUnit(kept) === unit) setNotePage((page) => page ?? kept.page);
  }, [scope, hydrated, props.path, props.document.kind, unit]);
  const marks = useViewerMarks(props.workspaceId, props.path);
  useOpenedMark(props.workspaceId, props.path, props.document.revision);
  const review = reviewStatus(marks.review, props.document.revision);
  const [navigation, setNavigation] = useState<SearchNavigation | null>(null);
  const [searchMatches, setSearchMatches] = useState<SearchMatch[]>([]);
  const [mapOpen, setMapOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [activePage, setActivePage] = useState(0);
  useEffect(() => {
    if (shownRevision.current === props.document.revision) return;
    shownRevision.current = props.document.revision;
    setNavigation(null); setSearchMatches([]);
    // A note with text keeps its revision and page. An empty editor takes the new revision, so its page must exist there.
    if (!reviewDrafts.composing(scope, props.path)) setNotePage((page) => (page === null ? null : emptyNotePage(page, noteCount)));
  }, [props.document.revision]);
  useEffect(() => { if (navigation) setMapOpen(false); }, [navigation]);
  const searchable = ["pdf", "docx", "xlsx", "csv", "jsonl", "parquet", "pptx"].includes(props.document.kind);
  // The page map remains PDF-only; review notes also support slides.
  const paged = props.document.kind === "pdf" && props.document.pageCount > 0;
  const pageMap = useMemo(() => (mapOpen ? { compact: props.compact, onClose: () => setMapOpen(false) } : null), [mapOpen, props.compact]);
  // Narrow readers keep one row: the stepper, Find and status, with the other tools behind More.
  // A phone without a stepper fits them all, so it keeps them on the row.
  const overflow = props.compact && (stepper !== null || !props.styles.touch);
  const labels = !props.compact || moreOpen;
  const tools = <>
    {paged ? <ToolbarButton theme={props.theme} styles={props.styles} icon="LayoutGrid" label={labels ? "Pages" : undefined} accessibilityLabel="Page map"
      variant="toggle" selected={mapOpen} onPress={() => setMapOpen(!mapOpen)} /> : null}
    {noteCount > 0 ? <ToolbarButton theme={props.theme} styles={props.styles} icon="MessageSquarePlus" label={labels ? "Add note" : undefined}
      accessibilityLabel={`Add note to ${unit} ${activePage + 1}`} variant="toggle" selected={notePage !== null} onPress={() => setNotePage(notePage === null ? activePage : null)} /> : null}
    {draft.notes.length > 0 ? <ToolbarButton theme={props.theme} styles={props.styles} icon="ClipboardList"
      label={labels ? `Review (${draft.notes.length})` : String(draft.notes.length)}
      accessibilityLabel={`Review notes (${draft.notes.length})`} onPress={() => openHostScreen(reviewScreen(props.workspaceId))} /> : null}
    {marks.ready ? <MarkReviewed marks={marks} status={review} revision={props.document.revision} labeled={labels} theme={props.theme} styles={props.styles} /> : null}
    <DownloadOriginal workspaceId={props.workspaceId} path={props.path} theme={props.theme} styles={props.styles} labeled={labels} />
    {besideChat ? <ToolbarButton theme={props.theme} styles={props.styles} icon="PanelRight" label={labels ? "Show beside chat" : undefined}
      accessibilityLabel="Show beside chat" onPress={besideChat} /> : null}
  </>;
  return <FindScope enabled={searchable} onFind={() => { if (searchable) setFinding(true); }}>
    <View style={props.styles.screen}>
    <View style={[props.styles.toolbar, { flexWrap: "wrap", rowGap: 4 }]}>
      {props.compact && !overflow ? null : stepper}
      {searchable ? <ToolbarButton theme={props.theme} styles={props.styles} icon="Search" label={props.compact ? undefined : "Find in document"} accessibilityLabel="Find in document"
        variant="toggle" selected={finding} onPress={() => { setFinding(!finding); if (finding) { setNavigation(null); setSearchMatches([]); } }} /> : null}
      {/* Status sits left of the spacer, so it appearing never moves the buttons. */}
      {marks.ready && review !== "never" ? <StatusPill theme={props.theme} styles={props.styles} status={review} label={props.compact ? "none" : "full"} /> : null}
      <View style={props.styles.toolbarSpacer} />
      {overflow ? <ToolbarButton theme={props.theme} styles={props.styles} icon="Ellipsis" accessibilityLabel="More actions" variant="toggle" selected={moreOpen}
        onPress={() => setMoreOpen(!moreOpen)} /> : <View style={[props.styles.toolbarGroup, { marginLeft: "auto", flexShrink: 1, minWidth: 0, flexWrap: "wrap", justifyContent: "flex-end", rowGap: 4 }]}>{tools}</View>}
    </View>
    {overflow && moreOpen ? <View style={[props.styles.toolbar, { flexWrap: "wrap", rowGap: 4 }]} accessibilityLabel="More actions">{tools}</View> : null}
    {props.compact && !overflow && stepper ? <View style={props.styles.toolbar}>{stepper}</View> : null}
    {notePage !== null ? <NoteComposer key={`${notePage}:${hydrated}`} scope={scope} workspaceId={props.workspaceId} path={props.path} revision={props.document.revision}
      page={notePage} unit={unit} password={props.password} draft={draft} theme={props.theme} styles={props.styles} onClose={() => setNotePage(null)} /> : null}
    {finding ? <FindPanel key={props.document.revision} workspaceId={props.workspaceId} path={props.path} password={props.password}
      revision={props.document.revision} pageLabel={props.document.kind === "pptx" ? "Slide" : "Page"} theme={props.theme} styles={props.styles} onNavigate={setNavigation}
      onMatches={setSearchMatches}
      onClose={() => { setFinding(false); setNavigation(null); setSearchMatches([]); }} /> : null}
    <ViewerContent {...props} navigation={navigation} searchMatches={searchMatches} pageMap={pageMap} onActivePage={noteCount > 0 ? setActivePage : undefined} />
  </View></FindScope>;
}

// Marking reviewed is always an explicit press, for the revision on screen; opening or scrolling never does it.
// The name stays the same, so screen readers hear whether the file is reviewed once, as the pressed state.
function MarkReviewed({ marks, status, revision, labeled, theme, styles }: {
  marks: ReturnType<typeof useViewerMarks>; status: DocumentReview; revision: string; labeled: boolean; theme: PluginScreenProps["theme"]; styles: Styles;
}) {
  const reviewed = status === "reviewed";
  return <ToolbarButton theme={theme} styles={styles} icon="Check" label={labeled ? "Mark reviewed" : undefined}
    accessibilityLabel="Mark reviewed" variant="toggle" selected={reviewed}
    onPress={() => reviewed ? marks.setReview(null, revision) : marks.setReview(revision)} />;
}

function SiblingStepper({ position, theme, styles, onOpen }: {
  position: SiblingPosition; theme: PluginScreenProps["theme"]; styles: Styles; onOpen(path: string): void;
}) {
  const { previous, next } = position;
  return <View style={[styles.toolbarGroup, { gap: 4 }]}>
    <ToolbarButton theme={theme} styles={styles} icon="ChevronLeft" accessibilityLabel="Previous document" disabled={previous === null}
      onPress={() => { if (previous !== null) onOpen(previous); }} />
    <Text style={styles.label} accessibilityLabel={`Document ${position.index + 1} of ${position.count}`}>Document {position.index + 1} of {position.count}</Text>
    <ToolbarButton theme={theme} styles={styles} icon="ChevronRight" accessibilityLabel="Next document" disabled={next === null}
      onPress={() => { if (next !== null) onOpen(next); }} />
  </View>;
}
