import type { SlotData, StreamDeckMessage } from "./types";
import type { WindowHub } from "./window-hub";
import { log } from "./log";

export interface DisplaySynchronizerConfig {
  windowHub: WindowHub;
  sendToAllStreamDeckClients: (message: StreamDeckMessage) => void;
}

export interface DisplaySynchronizer {
  handleFocusChanged: (options: { refreshStreamDeck: boolean }) => void;
  handleFocusedWindowContentChanged: () => void;
  fetchSlotsOfFocusedWindow: () => Promise<SlotData[]>;
  dispose: () => void;
}

export function createDisplaySynchronizer(config: DisplaySynchronizerConfig): DisplaySynchronizer {
  const { windowHub, sendToAllStreamDeckClients } = config;

  let syncRequested = false;
  let refreshOwedToStreamDeck = false;
  let syncLoopRunning = false;
  let disposed = false;
  let lastActivateState: boolean | undefined;
  const stopWaitingCallbacksOfFetchesInFlight = new Set<() => void>();

  function handleFocusChanged(options: { refreshStreamDeck: boolean }): void {
    stopWaitingForFetchesInFlight();
    requestSync(options);
  }

  function handleFocusedWindowContentChanged(): void {
    requestSync({ refreshStreamDeck: true });
  }

  function requestSync(options: { refreshStreamDeck: boolean }): void {
    if (disposed) return;
    syncRequested = true;
    if (options.refreshStreamDeck) {
      refreshOwedToStreamDeck = true;
    }
    void runSyncLoop();
  }

  function stopWaitingForFetchesInFlight(): void {
    for (const stopWaiting of [...stopWaitingCallbacksOfFetchesInFlight]) {
      stopWaiting();
    }
  }

  function fetchSlotsUntilFocusChanges(windowId: string): Promise<SlotData[] | undefined> {
    return new Promise((resolve, reject) => {
      const stopWaiting = (): void => {
        stopWaitingCallbacksOfFetchesInFlight.delete(stopWaiting);
        resolve(undefined);
      };
      stopWaitingCallbacksOfFetchesInFlight.add(stopWaiting);
      windowHub.fetchSlots(windowId).then(
        (slots) => {
          stopWaitingCallbacksOfFetchesInFlight.delete(stopWaiting);
          resolve(slots);
        },
        (err) => {
          stopWaitingCallbacksOfFetchesInFlight.delete(stopWaiting);
          reject(err);
        }
      );
    });
  }

  async function runSyncLoop(): Promise<void> {
    if (syncLoopRunning) return;
    syncLoopRunning = true;
    try {
      while (syncRequested && !disposed) {
        syncRequested = false;
        const focusedWindowSlots = await fetchFocusedWindowSlots();
        if (focusedWindowSlots === undefined) return;
        applyToStreamDeck(focusedWindowSlots);
      }
    } catch (err) {
      log(`[DisplaySync] Sync failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      syncLoopRunning = false;
    }
  }

  async function fetchFocusedWindowSlots(): Promise<{ focusedWindowId: string | undefined; slots: SlotData[] } | undefined> {
    while (!disposed) {
      const focusRevisionAtFetchStart = windowHub.focusRevision();
      const focusedWindowId = windowHub.focusedWindowId();
      const slots = focusedWindowId === undefined ? [] : await fetchSlotsUntilFocusChanges(focusedWindowId);
      if (disposed) return undefined;
      if (slots !== undefined && focusRevisionAtFetchStart === windowHub.focusRevision()) {
        return { focusedWindowId, slots };
      }
    }
    return undefined;
  }

  function applyToStreamDeck(focusedWindowSlots: { focusedWindowId: string | undefined; slots: SlotData[] }): void {
    const shouldActivate = focusedWindowSlots.slots.length > 0;

    if (shouldActivate !== lastActivateState) {
      lastActivateState = shouldActivate;
      log(
        `[DisplaySync] Sending ${shouldActivate ? "activate" : "deactivate"} (focusedWindow: ${focusedWindowSlots.focusedWindowId})`
      );
      sendToAllStreamDeckClients({ type: shouldActivate ? "activate" : "deactivate" });
    }

    if (refreshOwedToStreamDeck) {
      refreshOwedToStreamDeck = false;
      sendToAllStreamDeckClients({ type: "refresh" });
    }
  }

  async function fetchSlotsOfFocusedWindow(): Promise<SlotData[]> {
    const focusedWindowSlots = await fetchFocusedWindowSlots();
    return focusedWindowSlots === undefined ? [] : focusedWindowSlots.slots;
  }

  function dispose(): void {
    disposed = true;
    syncRequested = false;
    refreshOwedToStreamDeck = false;
    stopWaitingForFetchesInFlight();
  }

  return {
    handleFocusChanged,
    handleFocusedWindowContentChanged,
    fetchSlotsOfFocusedWindow,
    dispose,
  };
}
