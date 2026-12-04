import type { PluginTheme } from "@getpaseo/plugin";
import type { ReactNode } from "react";
import { View } from "react-native";
import { nextZoomStep, previousZoomStep, zoomGroupWidth, zoomLabel } from "./paging";
import { type Styles, ToolbarButton } from "./ui";

const ZOOM_LABEL_WIDTH = 44;
// An icon button is its 14 pt icon plus 8 pt padding per side, or the control size if larger.
const ICON_BUTTON_WIDTH = 30;

// The toolbar slot the zoom buttons sit in; it keeps its width whatever it holds.
export function ZoomGroup({ styles, children }: { styles: Styles; children: ReactNode }) {
  const gap = styles.compact ? 4 : 8;
  return (
    <View style={[styles.toolbarGroup, { width: zoomGroupWidth({ button: Math.max(ICON_BUTTON_WIDTH, styles.controlSize), label: ZOOM_LABEL_WIDTH, gap }), gap, justifyContent: "flex-end" }]}>
      {children}
    </View>
  );
}

export function ZoomButtons({ zoom, enabled, theme, styles, onZoom }: { zoom: number; enabled: boolean; theme: PluginTheme; styles: Styles; onZoom(zoom: number): void }) {
  return (
    <>
      <ToolbarButton theme={theme} styles={styles} icon="ZoomOut" accessibilityLabel="Zoom out" disabled={!enabled || zoom === 1} onPress={() => onZoom(previousZoomStep(zoom))} />
      <View style={{ width: ZOOM_LABEL_WIDTH }}>
        <ToolbarButton theme={theme} styles={styles} label={zoomLabel(zoom)} accessibilityLabel="Fit to width" disabled={!enabled || zoom === 1} onPress={() => onZoom(1)} />
      </View>
      <ToolbarButton theme={theme} styles={styles} icon="ZoomIn" accessibilityLabel="Zoom in" disabled={!enabled || zoom === nextZoomStep(zoom)} onPress={() => onZoom(nextZoomStep(zoom))} />
    </>
  );
}
