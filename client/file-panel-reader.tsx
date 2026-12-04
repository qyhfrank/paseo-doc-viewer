import type { PluginFilePanelProps, PluginOpenScreenInput } from "@getpaseo/plugin/client";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { DocumentScreen } from "./document-screen";
import { openScreenInputInTab, useTabSiblings } from "./file-tabs";
import { openFileOf, openHostScreen } from "./host-client";
import { encodeSiblings } from "./siblings";
import { readerLayout } from "./panel-layout";
import { makeStyles } from "./ui";

// The reader in Paseo's file tab, which already names the file, so it adds no header. The tab names the
// file by its absolute path on the host; opening it by that path saves a round trip to the daemon.
export function FilePanelReader({ file, workspaceId, host, theme, layout, navigation, params }: PluginFilePanelProps) {
  const [width, setWidth] = useState(0);
  const styles = useMemo(() => makeStyles(theme, layout.compact), [theme, layout.compact]);
  const queryClient = useQueryClient();
  // With openFile, a tab opened from a turn card or Documents steps through their documents; each step
  // opens the next file like a Files-tree click, so it replaces this tab while it is unmodified. The tab's
  // path is the workspace path openFile was given, which keys the documents it steps through.
  const openFile = openFileOf(navigation);
  const siblings = encodeSiblings(useTabSiblings(workspaceId, params.path) ?? []);
  const step = (input: PluginOpenScreenInput) => {
    if (openFile && !openScreenInputInTab(openFile, input)) openHostScreen(input);
  };
  // The daemon renders bounded pages and rows, so watching must not read the whole file through
  // the host handle. Polling in DocumentScreen remains a fallback for missed filesystem events.
  useEffect(() => file.watch((event) => {
    if (event.type !== "changed" && event.type !== "deleted") return;
    void queryClient.invalidateQueries({ queryKey: ["doc.locate", workspaceId, file.path] });
    void queryClient.invalidateQueries({ queryKey: ["doc.open", workspaceId, file.path] });
  }), [file, workspaceId, queryClient]);
  return (
    <View style={styles.screen} onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
      <DocumentScreen key={`${workspaceId}\0${file.path}`} host={host} theme={theme} layout={readerLayout(layout, width)} phone={layout.compact} chooser={false}
        params={openFile && siblings ? { workspaceId, siblings } : { workspaceId }} absolutePath={file.path} openDocument={step} />
    </View>
  );
}
