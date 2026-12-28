import type { ProviderRegistry } from "./provider-registry";
import { createWindowHub, type WindowHub } from "./window-hub";
import { createStreamDeckFront, type StreamDeckFront } from "./stream-deck-front";
import { createWslLeaderDialer, type WslLeaderDialer } from "./wsl-leader-dialer";
import { log } from "./log";

export interface LeaderConfig {
  port: number;
  ownWindowId: string;
  providerRegistry: ProviderRegistry;
  wslLeaderPort: number | undefined;
}

export interface Leader {
  start: () => Promise<void>;
  stop: () => void;
  notifyFocus: (windowId: string) => Promise<void>;
  notifyBlur: (windowId: string) => Promise<void>;
}

export function createLeader(config: LeaderConfig): Leader {
  const { port, ownWindowId, providerRegistry, wslLeaderPort } = config;

  const windowHub: WindowHub = createWindowHub({
    ownWindowId,
    providerRegistry,
    listener: {
      handleWindowRegistered: () => {},
      handleWindowFocused: (windowId) => streamDeckFront.handleWindowFocused(windowId),
      handleWindowBlurred: (windowId) => streamDeckFront.handleWindowBlurred(windowId),
      handleWindowChanged: (windowId) => streamDeckFront.handleWindowChanged(windowId),
      handleWindowRemoved: (windowId, wasFocused) => streamDeckFront.handleWindowRemoved(windowId, wasFocused),
      handleTaskComplete: (windowId, providerScopedScriptId, result) =>
        streamDeckFront.handleTaskComplete(windowId, providerScopedScriptId, result),
    },
  });

  const streamDeckFront: StreamDeckFront = createStreamDeckFront({ port, windowHub });

  const wslLeaderDialer: WslLeaderDialer | undefined =
    wslLeaderPort === undefined
      ? undefined
      : createWslLeaderDialer({
          wslLeaderPort,
          onConnected: (wslLeaderSocket) => windowHub.attachMemberSocket(wslLeaderSocket),
        });

  async function start(): Promise<void> {
    await streamDeckFront.start();
    log(`[Leader] Listening on port ${port}`);
    windowHub.start();
    if (wslLeaderDialer) {
      wslLeaderDialer.start();
    }
  }

  function stop(): void {
    if (wslLeaderDialer) {
      wslLeaderDialer.stop();
    }
    windowHub.stop();
    streamDeckFront.stop();
  }

  async function notifyFocus(windowId: string): Promise<void> {
    await windowHub.setWindowFocused(windowId);
  }

  async function notifyBlur(windowId: string): Promise<void> {
    await windowHub.setWindowBlurred(windowId);
  }

  return {
    start,
    stop,
    notifyFocus,
    notifyBlur,
  };
}
