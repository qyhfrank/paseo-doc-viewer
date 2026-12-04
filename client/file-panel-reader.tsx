import type { PluginFilePanelProps } from "@getpaseo/plugin/client";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { DocumentScreen } from "./document-screen";
import { readerLayout } from "./panel-layout";
import { makeStyles } from "./ui";

// The reader in Paseo's file tab, which already names the file, so it adds no header. The tab names the
// file by its absolute path on the host; opening it by that path saves a round trip to the daemon.
export function FilePanelReader({ file, workspaceId, host, theme, layout }: PluginFilePanelProps) {
  const [width, setWidth] = useState(0);
  const styles = useMemo(() => makeStyles(theme, layout.compact), [theme, layout.compact]);
  const queryClient = useQueryClient();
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
        params={{ workspaceId }} absolutePath={file.path} />
    </View>
  );
}
