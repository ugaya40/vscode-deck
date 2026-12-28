import * as http from "http";
import { WebSocketServer, WebSocket } from "ws";
import type { FollowerToLeaderMessage, LeaderToFollowerMessage } from "./types";
import type { ProviderRegistry } from "./provider-registry";
import type { Leader } from "./leader";
import { createWindowHub, type WindowHub } from "./window-hub";
import { createStreamDeckFront, type StreamDeckFront } from "./stream-deck-front";
import { log } from "./log";

const FRONT_FIRST_REOPEN_CHECK_INTERVAL_MS = 6000;
const FRONT_MAX_REOPEN_CHECK_INTERVAL_MS = 60000;
const FRONT_REOPEN_CHECK_INTERVAL_GROWTH_RATE = 2;
const FRONT_CLOSED_DURATION_MS = 2000;
const UPSTREAM_RETURN_GRACE_MS = 1000;

export interface WslLeaderConfig {
  hubPort: number;
  frontPort: number;
  ownWindowId: string;
  providerRegistry: ProviderRegistry;
}

export function createWslLeader(config: WslLeaderConfig): Leader {
  const { hubPort, frontPort, ownWindowId, providerRegistry } = config;

  let hubHttpServer: http.Server | undefined;
  let memberWsServer: WebSocketServer | undefined;
  let upstreamWsServer: WebSocketServer | undefined;
  let windowsLeaderSocket: WebSocket | undefined;
  let stopped = false;
  let frontTimer: ReturnType<typeof setTimeout> | undefined;
  let frontReopenCheckIntervalMs = FRONT_FIRST_REOPEN_CHECK_INTERVAL_MS;
  let frontListenFailureLogged = false;

  const windowHub: WindowHub = createWindowHub({
    ownWindowId,
    providerRegistry,
    listener: {
      handleWindowRegistered: (windowId) => {
        sendToWindowsLeader({ type: "register", windowId });
      },
      handleWindowFocused: (windowId) => {
        sendToWindowsLeader({ type: "focus", windowId });
        streamDeckFront.handleWindowFocused(windowId);
      },
      handleWindowBlurred: (windowId) => {
        sendToWindowsLeader({ type: "blur", windowId });
        streamDeckFront.handleWindowBlurred(windowId);
      },
      handleWindowChanged: (windowId) => {
        sendToWindowsLeader({ type: "change", windowId });
        streamDeckFront.handleWindowChanged(windowId);
      },
      handleWindowRemoved: (windowId, wasFocused) => {
        sendToWindowsLeader({ type: "disconnect", windowId });
        streamDeckFront.handleWindowRemoved(windowId, wasFocused);
      },
      handleTaskComplete: (windowId, providerScopedScriptId, result) => {
        sendToWindowsLeader({ type: "taskCompleteForward", windowId, slotDataId: providerScopedScriptId, result });
        streamDeckFront.handleTaskComplete(windowId, providerScopedScriptId, result);
      },
    },
  });

  const streamDeckFront: StreamDeckFront = createStreamDeckFront({ port: frontPort, windowHub });

  async function start(): Promise<void> {
    const startingHubHttpServer = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((resolve, reject) => {
      startingHubHttpServer.once("error", reject);
      startingHubHttpServer.listen(hubPort, "127.0.0.1", () => {
        startingHubHttpServer.off("error", reject);
        startingHubHttpServer.on("error", (err) => {
          log(`[WslLeader] Hub server error: ${err.message}`);
        });
        resolve();
      });
    });

    hubHttpServer = startingHubHttpServer;
    log(`[WslLeader] Listening on port ${hubPort}`);
    startHubWebSocketServers(startingHubHttpServer);
    windowHub.start();
    void openFront();
  }

  function stop(): void {
    stopped = true;
    clearFrontTimer();
    streamDeckFront.stop();
    if (windowsLeaderSocket) {
      windowsLeaderSocket.terminate();
      windowsLeaderSocket = undefined;
    }
    if (memberWsServer) {
      for (const memberSocket of memberWsServer.clients) {
        memberSocket.terminate();
      }
      memberWsServer.close();
      memberWsServer = undefined;
    }
    if (upstreamWsServer) {
      for (const upstreamSocket of upstreamWsServer.clients) {
        upstreamSocket.terminate();
      }
      upstreamWsServer.close();
      upstreamWsServer = undefined;
    }
    if (hubHttpServer) {
      hubHttpServer.closeAllConnections();
      hubHttpServer.close();
      hubHttpServer = undefined;
    }
    windowHub.stop();
  }

  function startHubWebSocketServers(listeningHubHttpServer: http.Server): void {
    const newMemberWsServer = new WebSocketServer({ noServer: true });
    const newUpstreamWsServer = new WebSocketServer({ noServer: true });
    memberWsServer = newMemberWsServer;
    upstreamWsServer = newUpstreamWsServer;

    listeningHubHttpServer.on("upgrade", (request, socket, head) => {
      const pathname = new URL(request.url || "/", `http://${request.headers.host}`).pathname;

      if (pathname === "/ws/internal") {
        newMemberWsServer.handleUpgrade(request, socket, head, (ws) => {
          newMemberWsServer.emit("connection", ws, request);
        });
      } else if (pathname === "/ws/upstream") {
        newUpstreamWsServer.handleUpgrade(request, socket, head, (ws) => {
          newUpstreamWsServer.emit("connection", ws, request);
        });
      } else {
        socket.destroy();
      }
    });

    newMemberWsServer.on("connection", (memberSocket: WebSocket) => {
      log("[WslLeader] New member connection");
      windowHub.attachMemberSocket(memberSocket);
    });

    newUpstreamWsServer.on("connection", (connectedWindowsLeaderSocket: WebSocket) => {
      becomeSubordinateTo(connectedWindowsLeaderSocket);
    });
  }

  function becomeSubordinateTo(connectedWindowsLeaderSocket: WebSocket): void {
    log("[WslLeader] Windows leader connected, becoming subordinate");
    const previousWindowsLeaderSocket = windowsLeaderSocket;
    windowsLeaderSocket = connectedWindowsLeaderSocket;
    if (previousWindowsLeaderSocket) {
      previousWindowsLeaderSocket.terminate();
    }

    clearFrontTimer();
    streamDeckFront.stop();

    connectedWindowsLeaderSocket.on("message", (data: Buffer) => {
      try {
        const message = JSON.parse(data.toString()) as LeaderToFollowerMessage;
        void handleWindowsLeaderMessage(connectedWindowsLeaderSocket, message);
      } catch (err) {
        log(`[WslLeader] Failed to parse Windows leader message: ${err}`);
      }
    });

    connectedWindowsLeaderSocket.on("error", (err) => {
      log(`[WslLeader] Windows leader socket error: ${err.message}`);
    });

    connectedWindowsLeaderSocket.on("close", () => {
      if (windowsLeaderSocket !== connectedWindowsLeaderSocket) return;
      windowsLeaderSocket = undefined;
      if (stopped) return;
      log("[WslLeader] Windows leader disconnected");
      frontReopenCheckIntervalMs = FRONT_FIRST_REOPEN_CHECK_INTERVAL_MS;
      clearFrontTimer();
      frontTimer = setTimeout(() => {
        void openFront();
      }, UPSTREAM_RETURN_GRACE_MS);
    });

    for (const windowId of windowHub.getWindowIds()) {
      sendToWindowsLeader({ type: "register", windowId });
    }
    const focusedWindowId = windowHub.focusedWindowId();
    if (focusedWindowId !== undefined) {
      sendToWindowsLeader({ type: "focus", windowId: focusedWindowId });
    }
  }

  async function handleWindowsLeaderMessage(
    requestingWindowsLeaderSocket: WebSocket,
    message: LeaderToFollowerMessage
  ): Promise<void> {
    const respond = (response: FollowerToLeaderMessage): void => {
      if (requestingWindowsLeaderSocket.readyState === WebSocket.OPEN) {
        requestingWindowsLeaderSocket.send(JSON.stringify(response));
      }
    };

    switch (message.type) {
      case "getSlots":
        respond({
          type: "slotsResponse",
          requestId: message.requestId,
          items: await windowHub.fetchSlots(message.windowId),
        });
        break;

      case "run":
        try {
          respond({
            type: "runResponse",
            requestId: message.requestId,
            result: await windowHub.runCommand(message.slotDataId),
          });
        } catch (err) {
          respond({
            type: "runResponse",
            requestId: message.requestId,
            result: { success: false, message: err instanceof Error ? err.message : "Unknown error" },
          });
        }
        break;

      case "cancel":
        try {
          respond({
            type: "cancelResponse",
            requestId: message.requestId,
            result: await windowHub.cancelCommand(message.slotDataId),
          });
        } catch (err) {
          respond({
            type: "cancelResponse",
            requestId: message.requestId,
            result: { success: false, message: err instanceof Error ? err.message : "Unknown error" },
          });
        }
        break;
    }
  }

  function sendToWindowsLeader(message: FollowerToLeaderMessage): void {
    if (windowsLeaderSocket && windowsLeaderSocket.readyState === WebSocket.OPEN) {
      windowsLeaderSocket.send(JSON.stringify(message));
    }
  }

  function clearFrontTimer(): void {
    if (frontTimer) {
      clearTimeout(frontTimer);
      frontTimer = undefined;
    }
  }

  async function openFront(): Promise<void> {
    frontTimer = undefined;
    if (stopped || windowsLeaderSocket) return;

    try {
      await streamDeckFront.start();
      if (frontListenFailureLogged) {
        log(`[WslLeader] Standalone: listening on port ${frontPort} again`);
        frontListenFailureLogged = false;
      }
    } catch (err) {
      if (!frontListenFailureLogged) {
        log(`[WslLeader] Standalone: could not listen on port ${frontPort} (${err instanceof Error ? err.message : String(err)})`);
        frontListenFailureLogged = true;
      }
    }

    if (stopped || windowsLeaderSocket) {
      streamDeckFront.stop();
      return;
    }

    clearFrontTimer();
    frontTimer = setTimeout(checkFrontReachability, frontReopenCheckIntervalMs);
  }

  function checkFrontReachability(): void {
    frontTimer = undefined;
    if (stopped || windowsLeaderSocket) return;

    if (streamDeckFront.isListening() && streamDeckFront.getConnectedClientCount() > 0) {
      frontReopenCheckIntervalMs = FRONT_FIRST_REOPEN_CHECK_INTERVAL_MS;
      frontTimer = setTimeout(checkFrontReachability, frontReopenCheckIntervalMs);
      return;
    }

    streamDeckFront.stop();
    frontReopenCheckIntervalMs = Math.min(
      frontReopenCheckIntervalMs * FRONT_REOPEN_CHECK_INTERVAL_GROWTH_RATE,
      FRONT_MAX_REOPEN_CHECK_INTERVAL_MS
    );
    frontTimer = setTimeout(() => {
      void openFront();
    }, FRONT_CLOSED_DURATION_MS);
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
