import { Platform, StyleSheet as RNStyleSheet, View, type LayoutChangeEvent } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Mic from "lucide-react-native/icons/mic";
import MicOff from "lucide-react-native/icons/mic-off";
import PhoneOff from "lucide-react-native/icons/phone-off";
import { iconButtonChromeGlyphSize } from "@/components/ui/icon-button-chrome";
import { foregroundIconColorMapping } from "@/components/ui/icon-color";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { VolumeMeter } from "@/components/volume-meter";
import { useVoiceTelemetry } from "@/contexts/voice-context";
import { useShortcutKeys } from "@/keyboard";
import type { Theme } from "@/styles/theme";
import { keepEditorFocused } from "./presentation";

const ThemedMic = withUnistyles(Mic);
const ThemedMicOff = withUnistyles(MicOff);
const ThemedPhoneOff = withUnistyles(PhoneOff);
const callDiscIcon = (theme: Theme) => ({ color: theme.colors.palette.white });

export function LiveVoiceRow({
  isMuted,
  isStopping,
  compact,
  onMute,
  onStop,
  onLayout,
}: {
  isMuted: boolean;
  isStopping: boolean;
  compact: boolean;
  onMute: () => void;
  onStop: () => void;
  onLayout?: (event: LayoutChangeEvent) => void;
}) {
  const { t } = useTranslation();
  const { volume, isSpeaking } = useVoiceTelemetry();
  const muteKeys = useShortcutKeys("paseo/message-input.voice-mute-toggle");
  const voiceKeys = useShortcutKeys("paseo/message-input.voice-toggle");
  const glyphSize = iconButtonChromeGlyphSize("large", compact);
  const targetStyle = Platform.OS === "android" ? styles.androidTarget : undefined;
  const MuteIcon = isMuted ? ThemedMicOff : ThemedMic;
  return (
    <View style={styles.row} onLayout={onLayout}>
      <View style={styles.meter}>
        <VolumeMeter
          volume={volume}
          isMuted={isMuted}
          isSpeaking={isSpeaking}
          orientation="horizontal"
          variant="compact"
        />
      </View>
      <ToolbarButton
        compact={compact}
        size="large"
        round
        label={t(isMuted ? "composer.voice.unmuteVoice" : "composer.voice.muteVoice")}
        shortcut={muteKeys}
        tooltipSide="top"
        style={targetStyle}
        disabled={isStopping}
        onPointerDown={keepEditorFocused}
        onPress={onMute}
      >
        <MuteIcon size={glyphSize} uniProps={foregroundIconColorMapping} />
      </ToolbarButton>
      <ToolbarButton
        compact={compact}
        size="large"
        round
        label={t("composer.voice.stopVoice")}
        shortcut={voiceKeys}
        tooltipSide="top"
        style={targetStyle}
        disabled={isStopping}
        onPointerDown={keepEditorFocused}
        onPress={onStop}
      >
        <View style={styles.stopDisc}>
          <ThemedPhoneOff size={glyphSize} uniProps={callDiscIcon} />
        </View>
      </ToolbarButton>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    flexShrink: 0,
    alignItems: "center",
    paddingHorizontal: theme.spacing[2],
    columnGap: theme.spacing[1],
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius["2xl"],
  },
  meter: {
    flex: 1,
    alignItems: "center",
  },
  androidTarget: { width: 48, height: 48 },
  stopDisc: {
    ...RNStyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.palette.red[600],
    borderRadius: theme.borderRadius.full,
    margin: theme.spacing[0.5],
  },
}));
