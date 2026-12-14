import React from "react";
import { act, cleanup, render } from "@testing-library/react";
import { Dimensions } from "react-native";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ComposerKeyboardScopeProvider } from "@/composer/keyboard-scope";
import type { MessagePayload, TextReplacement } from "@/composer/types";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import type { useVoiceOptional } from "@/contexts/voice-context";
import {
  PointerCapabilitiesProvider,
  type PointerCapabilitiesSource,
} from "@/hooks/pointer-capabilities";
import type { SendShortcut } from "@/hooks/use-settings";
import { HardwareKeyboardPresenceProvider, type HardwareKeyboardPresenceSource } from "@/keyboard";
import { createHardwareKeyboardPresence } from "@/keyboard/internal/hardware-presence";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { MessageInput, type MessageInputRef } from "./input";
import { LiveVoiceRow } from "./live-voice-row";
import type { MessageInputKeyboardActionKind } from "./state";

vi.stubGlobal("React", React);

type VoiceFixture = ReturnType<typeof useVoiceOptional>;
const VoiceFixtureContext = React.createContext<VoiceFixture>(null);

vi.mock(import("@/contexts/voice-context"), async (importOriginal) => ({
  ...(await importOriginal()),
  useVoiceOptional: () => React.useContext(VoiceFixtureContext),
  useVoiceTelemetry: () => ({ volume: 0, isSpeaking: false, segmentDuration: 0 }),
}));

vi.mock(import("@/hooks/use-dictation-audio-source"), () => ({
  useDictationAudioSource: ({ onPcmSegment }) => ({
    start: async () => onPcmSegment("AA=="),
    stop: async () => undefined,
    volume: 0,
    isPaused: false,
  }),
}));

function createPendingDictation() {
  let receiveMessage: ((message: SessionOutboundMessage) => void) | null = null;
  const completed = Promise.withResolvers<string>();
  const finishDictationStream = vi.fn(async (dictationId: string) => ({
    dictationId,
    text: await completed.promise,
  }));
  const cancelDictationStream = vi.fn();
  const client = {
    isConnected: true,
    subscribeConnectionStatus: () => () => undefined,
    on: () => () => undefined,
    subscribeRawMessages: (listener: (message: SessionOutboundMessage) => void) => {
      receiveMessage = listener;
      return () => {
        receiveMessage = null;
      };
    },
    startDictationStream: vi.fn(),
    sendDictationStreamChunk: (dictationId: string, seq: number) => {
      receiveMessage?.({ type: "dictation_stream_ack", payload: { dictationId, ackSeq: seq } });
    },
    finishDictationStream,
    cancelDictationStream,
  } as unknown as DaemonClient;
  return { client, completed, finishDictationStream, cancelDictationStream };
}

const FINE_POINTER_SNAPSHOT = { finePointer: true, touchScreen: false };
const COARSE_POINTER_SNAPSHOT = { finePointer: false, touchScreen: true };

const FINE_POINTER_SOURCE: PointerCapabilitiesSource = {
  getSnapshot: () => FINE_POINTER_SNAPSHOT,
  subscribe: () => () => {},
  hasTouchPrimaryPointer: () => false,
};

const COARSE_POINTER_SOURCE: PointerCapabilitiesSource = {
  getSnapshot: () => COARSE_POINTER_SNAPSHOT,
  subscribe: () => () => {},
  hasTouchPrimaryPointer: () => true,
};

const NO_HARDWARE_KEYBOARD: HardwareKeyboardPresenceSource = createHardwareKeyboardPresence({
  read: () => false,
  watch: () => () => {},
});

const EMPTY_REPLACEMENT: TextReplacement = {
  kind: "initial",
  key: "initial:0",
  text: "",
};

const EMPTY_ATTACHMENTS: [] = [];
const EMPTY_MENU_ITEMS: [] = [];

function renderComposer(options: {
  sendShortcut?: SendShortcut;
  pointer?: PointerCapabilitiesSource;
  hardwareKeyboard?: HardwareKeyboardPresenceSource;
  client?: DaemonClient;
  onSubmit: (payload: MessagePayload) => void;
}) {
  const inputRef = React.createRef<MessageInputRef>();
  const Harness = () => {
    const handleStopVoice = React.useCallback(() => inputRef.current?.stopVoice(), []);
    const voice = React.useContext(VoiceFixtureContext);
    const [value, setValue] = React.useState("");
    const [textReplacement, setTextReplacement] = React.useState(EMPTY_REPLACEMENT);
    const handleSubmit = React.useCallback((payload: MessagePayload) => {
      options.onSubmit(payload);
      setValue("");
      setTextReplacement((previous) => ({
        kind: "replace",
        key: previous.key + ":send",
        text: "",
      }));
    }, []);
    return (
      <CoreRegistriesProvider>
        <ViewportProvider>
          <ToastProvider>
            <PointerCapabilitiesProvider value={options.pointer ?? FINE_POINTER_SOURCE}>
              <ComposerKeyboardScopeProvider isPaneFocused isActiveComposer isCommandCenterTarget>
                {voice?.isRealtimeVoiceLive ? (
                  <LiveVoiceRow
                    compact
                    isMuted={voice.isMuted}
                    isStopping={false}
                    onMute={voice.toggleMute}
                    onStop={handleStopVoice}
                  />
                ) : null}
                <MessageInput
                  ref={inputRef}
                  value={value}
                  onChangeText={setValue}
                  onSubmit={handleSubmit}
                  attachments={EMPTY_ATTACHMENTS}
                  cwd="/workspace"
                  attachmentMenuItems={EMPTY_MENU_ITEMS}
                  client={options.client ?? null}
                  voiceServerId="server"
                  voiceAgentId="agent"
                  defaultSendBehavior="interrupt"
                  sendShortcut={options.sendShortcut ?? "enter"}
                  textReplacement={textReplacement}
                />
              </ComposerKeyboardScopeProvider>
            </PointerCapabilitiesProvider>
          </ToastProvider>
        </ViewportProvider>
      </CoreRegistriesProvider>
    );
  };

  function tree(voice: VoiceFixture) {
    const composer = options.hardwareKeyboard ? (
      <HardwareKeyboardPresenceProvider value={options.hardwareKeyboard}>
        <Harness />
      </HardwareKeyboardPresenceProvider>
    ) : (
      <Harness />
    );
    return <VoiceFixtureContext.Provider value={voice}>{composer}</VoiceFixtureContext.Provider>;
  }

  const rendered = render(tree(null));
  return {
    setVoice: (voice: VoiceFixture) => rendered.rerender(tree(voice)),
    runKeyboardAction: (action: MessageInputKeyboardActionKind) =>
      act(() => void inputRef.current?.runKeyboardAction(action)),
  };
}

describe("MessageInput Enter-to-send across compact and desktop/touch capabilities", () => {
  beforeEach(() => {
    delete window.paseoDesktop;
  });

  afterEach(async () => {
    cleanup();
    delete window.paseoDesktop;
    await page.viewport(1280, 800);
  });

  it("submits on Enter and inserts newline on Shift+Enter in a narrow desktop web viewport (520px)", async () => {
    await page.viewport(520, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(520);

    const submitted: MessagePayload[] = [];
    renderComposer({ onSubmit: (payload) => submitted.push(payload) });

    const textbox = page.getByRole("textbox", { name: "Message agent..." });
    await textbox.click();
    await userEvent.type(textbox, "hello compact web");
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
    await expect.element(textbox).toHaveValue("hello compact web\n");
    expect(submitted).toEqual([]);

    await userEvent.type(textbox, "second line");
    await userEvent.keyboard("{Enter}");
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.text).toBe("hello compact web\nsecond line");
  });

  it("respects mod-enter in a narrow desktop web viewport (520px)", async () => {
    await page.viewport(520, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(520);

    const submitted: MessagePayload[] = [];
    renderComposer({ sendShortcut: "mod-enter", onSubmit: (payload) => submitted.push(payload) });

    const textbox = page.getByRole("textbox", { name: "Message agent..." });
    await textbox.click();
    await userEvent.type(textbox, "line 1");
    await userEvent.keyboard("{Enter}");
    await expect.element(textbox).toHaveValue("line 1\n");
    expect(submitted).toEqual([]);

    await userEvent.type(textbox, "line 2");
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.text).toBe("line 1\nline 2");
  });

  it("inserts newline on Enter without submitting in a narrow touch-only mobile web viewport (390px)", async () => {
    await page.viewport(390, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(390);

    const submitted: MessagePayload[] = [];
    renderComposer({
      pointer: COARSE_POINTER_SOURCE,
      hardwareKeyboard: NO_HARDWARE_KEYBOARD,
      onSubmit: (payload) => submitted.push(payload),
    });

    const textbox = page.getByRole("textbox", { name: "Message agent..." });
    await textbox.click();
    await userEvent.type(textbox, "touch draft");
    await userEvent.keyboard("{Enter}");
    await expect.element(textbox).toHaveValue("touch draft\n");
    expect(submitted).toEqual([]);
  });

  it("keeps a single focused editor through live voice and sends an idle message once", async () => {
    await page.viewport(390, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(390);

    const submitted: MessagePayload[] = [];
    const { setVoice } = renderComposer({ onSubmit: (payload) => submitted.push(payload) });
    const textbox = page.getByRole("textbox", { name: "Message agent..." });
    const editor = textbox.element() as HTMLTextAreaElement;
    const draft = "first line\nsecond line\nthird line";
    await textbox.fill(draft);
    const maximize = page.getByRole("button", { name: "Fullscreen", exact: true });
    await maximize.click();
    await expect.element(page.getByTestId("composer-fullscreen")).toBeVisible();
    editor.setSelectionRange(6, 10);

    const stopVoice = vi.fn(async () => setVoice(null));
    const toggleMute = vi.fn(() => setVoice({ ...liveVoice, isMuted: true }));
    const liveVoice: NonNullable<VoiceFixture> = {
      phase: "listening",
      isVoiceMode: true,
      isVoiceSwitching: false,
      isRealtimeVoiceLive: true,
      isMuted: false,
      activeServerId: "server",
      activeAgentId: "agent",
      isVoiceModeForAgent: (serverId, agentId) => serverId === "server" && agentId === "agent",
      startVoice: vi.fn(),
      stopVoice,
      shouldCancelAgentOnStop: () => false,
      toggleMute,
    };
    setVoice(liveVoice);

    await expect.element(page.getByTestId("composer-fullscreen")).not.toBeInTheDocument();
    await expect.element(maximize).not.toBeInTheDocument();
    await expect.element(textbox).toHaveValue(draft);
    await expect.element(textbox).toHaveFocus();
    expect(textbox.element()).toBe(editor);
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([6, 10]);
    await expect
      .element(page.getByRole("button", { name: "Start dictation" }))
      .not.toBeInTheDocument();

    const stop = page.getByRole("button", { name: "Stop voice" });
    await expect.element(stop).toBeVisible();
    await page.getByRole("button", { name: "Mute voice", exact: true }).click();
    await expect
      .element(page.getByRole("button", { name: "Unmute voice", exact: true }))
      .toBeVisible();
    await expect.element(textbox).toHaveFocus();
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([6, 10]);

    const send = page.getByRole("button", { name: "Send message", exact: true });
    await expect.element(send).toBeEnabled();
    await send.click();
    await expect.element(textbox).toHaveValue("");
    await expect.element(send).toBeDisabled();
    expect(submitted).toEqual([
      { text: draft, attachments: [], cwd: "/workspace", forceSend: undefined },
    ]);

    await textbox.fill("next draft");
    editor.setSelectionRange(2, 4);
    await stop.click();
    expect(stopVoice).toHaveBeenCalledOnce();
    await expect.element(stop).not.toBeInTheDocument();
    await expect.element(textbox).toHaveFocus();
    await expect.element(textbox).toHaveValue("next draft");
    expect(textbox.element()).toBe(editor);
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([2, 4]);
  });

  it("keeps mute and Stop voice operable while a cascaded call changes agents", async () => {
    const { runKeyboardAction, setVoice } = renderComposer({ onSubmit: vi.fn() });
    const stopVoice = vi.fn(async () => setVoice(null));
    const toggleMute = vi.fn(() => setVoice({ ...switching, isMuted: true }));
    const switching: NonNullable<VoiceFixture> = {
      phase: "starting",
      isVoiceMode: true,
      isVoiceSwitching: true,
      isRealtimeVoiceLive: false,
      isMuted: false,
      activeServerId: "server",
      activeAgentId: "agent",
      isVoiceModeForAgent: () => true,
      startVoice: vi.fn(),
      stopVoice,
      shouldCancelAgentOnStop: () => false,
      toggleMute,
    };
    setVoice(switching);

    const stop = page.getByRole("button", { name: "Stop voice", exact: true });
    await expect.element(stop).toBeEnabled();
    await page.getByRole("button", { name: "Mute realtime voice", exact: true }).click();
    await expect
      .element(page.getByRole("button", { name: "Unmute realtime voice", exact: true }))
      .toBeVisible();

    runKeyboardAction("voice-toggle");
    expect(stopVoice).toHaveBeenCalledOnce();
    await expect.element(stop).not.toBeInTheDocument();
  });

  it.each(["listening", "stopping"] as const)(
    "keeps dictation from taking over a cascaded call while %s",
    async (phase) => {
      const dictation = createPendingDictation();
      const { runKeyboardAction, setVoice } = renderComposer({
        client: dictation.client,
        onSubmit: vi.fn(),
      });
      const cascaded: NonNullable<VoiceFixture> = {
        phase,
        isVoiceMode: true,
        isVoiceSwitching: phase === "stopping",
        isRealtimeVoiceLive: false,
        isMuted: false,
        activeServerId: "server",
        activeAgentId: "agent",
        isVoiceModeForAgent: () => true,
        startVoice: vi.fn(),
        stopVoice: vi.fn(),
        shouldCancelAgentOnStop: () => false,
        toggleMute: vi.fn(),
      };
      setVoice(cascaded);

      const stop = page.getByRole("button", { name: "Stop realtime voice and interrupt turn" });
      runKeyboardAction("dictation-toggle");
      await expect.element(stop).toBeVisible();
      expect(dictation.client.startDictationStream).not.toHaveBeenCalled();

      setVoice({
        ...cascaded,
        activeAgentId: "other-agent",
        isVoiceModeForAgent: () => false,
      });
      const mic = page.getByRole("button", { name: "Start dictation", exact: true });
      await expect.element(mic).toBeDisabled();
      runKeyboardAction("dictation-toggle");
      expect(dictation.client.startDictationStream).not.toHaveBeenCalled();
    },
  );

  it("rejects a voice start while dictation is processing and preserves the accepted transcript", async () => {
    const dictation = createPendingDictation();
    const { runKeyboardAction, setVoice } = renderComposer({
      client: dictation.client,
      onSubmit: vi.fn(),
    });
    const voice: NonNullable<VoiceFixture> = {
      phase: "disabled",
      isVoiceMode: false,
      isVoiceSwitching: false,
      isRealtimeVoiceLive: false,
      isMuted: false,
      activeServerId: null,
      activeAgentId: null,
      isVoiceModeForAgent: () => false,
      startVoice: vi.fn(),
      stopVoice: vi.fn(),
      shouldCancelAgentOnStop: () => false,
      toggleMute: vi.fn(),
    };
    setVoice({ ...voice, phase: "starting", isVoiceSwitching: true });
    runKeyboardAction("dictation-toggle");
    expect(dictation.client.startDictationStream).not.toHaveBeenCalled();

    setVoice(voice);
    const textbox = page.getByRole("textbox", { name: "Message agent..." });
    await textbox.fill("draft");
    await page.getByRole("button", { name: "Start dictation" }).click();
    await page.getByRole("button", { name: "Insert transcription", exact: true }).click();
    await expect.poll(() => dictation.finishDictationStream.mock.calls.length).toBe(1);

    runKeyboardAction("voice-toggle");
    expect(voice.startVoice).not.toHaveBeenCalled();
    await expect
      .element(page.getByText("Finish dictation before starting voice mode"))
      .toBeVisible();

    // A voice snapshot can also arrive independently of this composer's start action.
    setVoice({
      ...voice,
      phase: "listening",
      isVoiceMode: true,
      isRealtimeVoiceLive: true,
      activeServerId: "server",
      activeAgentId: "agent",
      isVoiceModeForAgent: () => true,
    });
    dictation.completed.resolve("accepted transcription");
    await expect.element(textbox).toHaveValue("draft accepted transcription");
    expect(dictation.cancelDictationStream).not.toHaveBeenCalled();
  });

  // Keep this last: getIsElectron() latches true once window.paseoDesktop is observed.
  it("submits on Enter in a narrow Electron window even when pointer/hardware presence reports coarse", async () => {
    window.paseoDesktop = { platform: "linux" };
    await page.viewport(520, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(520);

    const submitted: MessagePayload[] = [];
    renderComposer({
      pointer: COARSE_POINTER_SOURCE,
      hardwareKeyboard: NO_HARDWARE_KEYBOARD,
      onSubmit: (payload) => submitted.push(payload),
    });

    const textbox = page.getByRole("textbox", { name: "Message agent..." });
    await textbox.click();
    await userEvent.type(textbox, "electron narrow");
    await userEvent.keyboard("{Enter}");
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.text).toBe("electron narrow");
  });
});
