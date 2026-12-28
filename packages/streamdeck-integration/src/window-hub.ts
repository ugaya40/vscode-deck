import { WebSocket } from "ws";
import type {
  SlotData,
  RunResult,
  CancelResult,
  TaskResult,
  FollowerToLeaderMessage,
  LeaderToFollowerMessage,
} from "./types";
import type { ProviderRegistry } from "./provider-registry";
import { log } from "./log";

const MEMBER_REQUEST_TIMEOUT_MS = 5000;

export interface WindowHubListener {
  handleWindowRegistered: (windowId: string) => void | Promise<void>;
  handleWindowFocused: (windowId: string) => void | Promise<void>;
  handleWindowBlurred: (windowId: string) => void | Promise<void>;
  handleWindowChanged: (windowId: string) => void | Promise<void>;
  handleWindowRemoved: (windowId: string, wasFocused: boolean) => void | Promise<void>;
  handleTaskComplete: (windowId: string, providerScopedScriptId: string, result: TaskResult) => void | Promise<void>;
}

export interface WindowHubConfig {
  ownWindowId: string;
  providerRegistry: ProviderRegistry;
  listener: WindowHubListener;
}

export interface WindowHub {
  start: () => void;
  stop: () => void;
  attachMemberSocket: (memberSocket: WebSocket) => void;
  setWindowFocused: (windowId: string) => Promise<void>;
  setWindowBlurred: (windowId: string) => Promise<void>;
  focusedWindowId: () => string | undefined;
  focusRevision: () => number;
  getWindowIds: () => string[];
  fetchSlots: (windowId: string) => Promise<SlotData[]>;
  runCommand: (slotDataId: string) => Promise<RunResult>;
  cancelCommand: (slotDataId: string) => Promise<CancelResult>;
}

export function createWindowHub(config: WindowHubConfig): WindowHub {
  const { ownWindowId, providerRegistry, listener } = config;

  const memberSocketByWindowId = new Map<string, WebSocket>();
  const pendingRequests = new Map<
    string,
    { memberSocket: WebSocket; resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  let currentFocusedWindowId: string | undefined;
  let currentFocusRevision = 0;
  let providerChangeDisposable: { dispose: () => void } | undefined;
  let taskCompleteDisposable: { dispose: () => void } | undefined;

  function start(): void {
    providerChangeDisposable = providerRegistry.onDidChange(() => {
      void notifyListener(() => listener.handleWindowChanged(ownWindowId));
    });

    taskCompleteDisposable = providerRegistry.onTaskComplete((event) => {
      void notifyListener(() => listener.handleTaskComplete(ownWindowId, event.scriptId, event.result));
    });
  }

  function stop(): void {
    if (providerChangeDisposable) {
      providerChangeDisposable.dispose();
      providerChangeDisposable = undefined;
    }
    if (taskCompleteDisposable) {
      taskCompleteDisposable.dispose();
      taskCompleteDisposable = undefined;
    }
    memberSocketByWindowId.clear();
    pendingRequests.clear();
    changeFocusedWindow(undefined);
  }

  function changeFocusedWindow(windowId: string | undefined): void {
    if (currentFocusedWindowId === windowId) return;
    currentFocusedWindowId = windowId;
    currentFocusRevision += 1;
  }

  async function setWindowFocused(windowId: string): Promise<void> {
    changeFocusedWindow(windowId);
    await notifyListener(() => listener.handleWindowFocused(windowId));
  }

  async function setWindowBlurred(windowId: string): Promise<void> {
    if (currentFocusedWindowId !== windowId) return;
    changeFocusedWindow(undefined);
    await notifyListener(() => listener.handleWindowBlurred(windowId));
  }

  function focusedWindowId(): string | undefined {
    return currentFocusedWindowId;
  }

  function focusRevision(): number {
    return currentFocusRevision;
  }

  async function notifyListener(notify: () => void | Promise<void>): Promise<void> {
    try {
      await notify();
    } catch (err) {
      log(`[Hub] Listener failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function attachMemberSocket(memberSocket: WebSocket): void {
    memberSocket.on("message", async (data: Buffer) => {
      try {
        const message = JSON.parse(data.toString()) as FollowerToLeaderMessage;
        await handleMemberMessage(memberSocket, message);
      } catch (err) {
        log(`[Hub] Failed to handle member message: ${err}`);
      }
    });

    memberSocket.on("close", async () => {
      for (const pending of [...pendingRequests.values()]) {
        if (pending.memberSocket === memberSocket) {
          pending.reject(new Error("Member socket closed"));
        }
      }

      const windowIdsOfClosedSocket: string[] = [];
      for (const [windowId, socket] of memberSocketByWindowId) {
        if (socket === memberSocket) {
          windowIdsOfClosedSocket.push(windowId);
        }
      }
      await removeMemberWindows(windowIdsOfClosedSocket);
    });

    memberSocket.on("error", (err) => {
      log(`[Hub] Member socket error: ${err.message}`);
    });
  }

  async function removeMemberWindows(windowIds: string[]): Promise<void> {
    const removedWindows: { windowId: string; wasFocused: boolean }[] = [];
    for (const windowId of windowIds) {
      if (!memberSocketByWindowId.delete(windowId)) continue;
      log(`[Hub] Window removed: ${windowId}`);
      const wasFocused = currentFocusedWindowId === windowId;
      if (wasFocused) {
        changeFocusedWindow(undefined);
      }
      removedWindows.push({ windowId, wasFocused });
    }
    for (const removedWindow of removedWindows) {
      await notifyListener(() => listener.handleWindowRemoved(removedWindow.windowId, removedWindow.wasFocused));
    }
  }

  async function handleMemberMessage(memberSocket: WebSocket, message: FollowerToLeaderMessage): Promise<void> {
    switch (message.type) {
      case "register":
        log(`[Hub] Window registered: ${message.windowId}`);
        memberSocketByWindowId.set(message.windowId, memberSocket);
        await notifyListener(() => listener.handleWindowRegistered(message.windowId));
        break;

      case "focus":
        await setWindowFocused(message.windowId);
        break;

      case "blur":
        await setWindowBlurred(message.windowId);
        break;

      case "change":
        await notifyListener(() => listener.handleWindowChanged(message.windowId));
        break;

      case "disconnect":
        await removeMemberWindows([message.windowId]);
        break;

      case "slotsResponse":
      case "runResponse":
      case "cancelResponse": {
        const pending = pendingRequests.get(message.requestId);
        if (pending) {
          pendingRequests.delete(message.requestId);
          if (message.type === "slotsResponse") {
            pending.resolve(message.items);
          } else {
            pending.resolve(message.result);
          }
        }
        break;
      }

      case "taskCompleteForward":
        await notifyListener(() => listener.handleTaskComplete(message.windowId, message.slotDataId, message.result));
        break;
    }
  }

  function getWindowIds(): string[] {
    return [ownWindowId, ...memberSocketByWindowId.keys()];
  }

  async function fetchSlots(windowId: string): Promise<SlotData[]> {
    try {
      if (windowId === ownWindowId) {
        return providerRegistry.getAggregatedSlots(ownWindowId);
      }
      const memberSocket = memberSocketByWindowId.get(windowId);
      if (!memberSocket) {
        return [];
      }
      return await requestFromMember<SlotData[]>(memberSocket, {
        type: "getSlots",
        requestId: generateRequestId(),
        windowId,
      });
    } catch (err) {
      log(`[Hub] Failed to fetch slots of ${windowId}: ${err}`);
      return [];
    }
  }

  function getTargetWindowId(slotDataId: string): string | undefined {
    const firstColonIndex = slotDataId.indexOf(":");
    if (firstColonIndex === -1) return undefined;
    return slotDataId.slice(0, firstColonIndex);
  }

  async function runCommand(slotDataId: string): Promise<RunResult> {
    const targetWindowId = getTargetWindowId(slotDataId);
    if (!targetWindowId) {
      return { success: false, message: "Invalid slotDataId format" };
    }

    if (targetWindowId === ownWindowId) {
      return providerRegistry.runCommand(slotDataId);
    }

    const memberSocket = memberSocketByWindowId.get(targetWindowId);
    if (!memberSocket) {
      return { success: false, message: "Window not found" };
    }

    try {
      return await requestFromMember<RunResult>(memberSocket, {
        type: "run",
        requestId: generateRequestId(),
        slotDataId,
      });
    } catch (err) {
      log(`[Hub] Failed to run command on member window: ${err}`);
      return { success: false, message: "Failed to execute command" };
    }
  }

  async function cancelCommand(slotDataId: string): Promise<CancelResult> {
    const targetWindowId = getTargetWindowId(slotDataId);
    if (!targetWindowId) {
      return { success: false, message: "Invalid slotDataId format" };
    }

    if (targetWindowId === ownWindowId) {
      return providerRegistry.cancelCommand(slotDataId);
    }

    const memberSocket = memberSocketByWindowId.get(targetWindowId);
    if (!memberSocket) {
      return { success: false, message: "Window not found" };
    }

    try {
      return await requestFromMember<CancelResult>(memberSocket, {
        type: "cancel",
        requestId: generateRequestId(),
        slotDataId,
      });
    } catch (err) {
      log(`[Hub] Failed to cancel command on member window: ${err}`);
      return { success: false, message: "Failed to cancel command" };
    }
  }

  function requestFromMember<T>(memberSocket: WebSocket, message: LeaderToFollowerMessage): Promise<T> {
    return new Promise((resolve, reject) => {
      if (memberSocket.readyState !== WebSocket.OPEN) {
        reject(new Error("Member socket is not open"));
        return;
      }

      const timeout = setTimeout(() => {
        pendingRequests.delete(message.requestId);
        reject(new Error("Request timeout"));
      }, MEMBER_REQUEST_TIMEOUT_MS);

      pendingRequests.set(message.requestId, {
        memberSocket,
        resolve: (value) => {
          clearTimeout(timeout);
          resolve(value as T);
        },
        reject: (err) => {
          clearTimeout(timeout);
          pendingRequests.delete(message.requestId);
          reject(err);
        },
      });

      memberSocket.send(JSON.stringify(message));
    });
  }

  return {
    start,
    stop,
    attachMemberSocket,
    setWindowFocused,
    setWindowBlurred,
    focusedWindowId,
    focusRevision,
    getWindowIds,
    fetchSlots,
    runCommand,
    cancelCommand,
  };
}

function generateRequestId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
