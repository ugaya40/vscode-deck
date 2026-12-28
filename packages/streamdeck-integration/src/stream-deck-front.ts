import * as http from "http";
import { WebSocketServer, WebSocket } from "ws";
import type { StreamDeckMessage, TaskResult } from "./types";
import type { WindowHub } from "./window-hub";
import { createTokenManager, extractBearerToken } from "./token";
import { createDisplaySynchronizer, type DisplaySynchronizer } from "./display-synchronizer";
import { log } from "./log";

export interface StreamDeckFrontConfig {
  port: number;
  windowHub: WindowHub;
}

export interface StreamDeckFront {
  start: () => Promise<void>;
  stop: () => void;
  isListening: () => boolean;
  getConnectedClientCount: () => number;
  handleWindowFocused: (windowId: string) => void;
  handleWindowBlurred: (windowId: string) => void;
  handleWindowChanged: (windowId: string) => void;
  handleWindowRemoved: (windowId: string, wasFocused: boolean) => void;
  handleTaskComplete: (windowId: string, providerScopedScriptId: string, result: TaskResult) => void;
}

export function createStreamDeckFront(config: StreamDeckFrontConfig): StreamDeckFront {
  const { port, windowHub } = config;

  let httpServer: http.Server | undefined;
  let memberWsServer: WebSocketServer | undefined;
  let streamDeckWsServer: WebSocketServer | undefined;
  const streamDeckClients = new Set<WebSocket>();
  const memberSocketsAcceptedHere = new Set<WebSocket>();
  let startingPromise: Promise<void> | undefined;
  let stopRequestedWhileStarting = false;
  let displaySynchronizer: DisplaySynchronizer | undefined;
  const tokenManager = createTokenManager();

  function start(): Promise<void> {
    if (httpServer) return Promise.resolve();
    if (!startingPromise) {
      stopRequestedWhileStarting = false;
      startingPromise = listen().finally(() => {
        startingPromise = undefined;
      });
    }
    return startingPromise;
  }

  async function listen(): Promise<void> {
    const startingHttpServer = http.createServer((req, res) => {
      void handleHttpRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      startingHttpServer.once("error", reject);
      startingHttpServer.listen(port, "127.0.0.1", () => {
        startingHttpServer.off("error", reject);
        startingHttpServer.on("error", (err) => {
          log(`[Front] HTTP server error: ${err.message}`);
        });
        resolve();
      });
    });

    if (stopRequestedWhileStarting) {
      startingHttpServer.close();
      return;
    }

    httpServer = startingHttpServer;
    const newDisplaySynchronizer = createDisplaySynchronizer({
      windowHub,
      sendToAllStreamDeckClients: notifyStreamDeck,
    });
    displaySynchronizer = newDisplaySynchronizer;
    startWebSocketServers(startingHttpServer, newDisplaySynchronizer);
  }

  function stop(): void {
    if (startingPromise) {
      stopRequestedWhileStarting = true;
    }
    for (const streamDeckClient of streamDeckClients) {
      streamDeckClient.terminate();
    }
    streamDeckClients.clear();
    for (const memberSocket of memberSocketsAcceptedHere) {
      memberSocket.terminate();
    }
    memberSocketsAcceptedHere.clear();
    if (memberWsServer) {
      memberWsServer.close();
      memberWsServer = undefined;
    }
    if (streamDeckWsServer) {
      streamDeckWsServer.close();
      streamDeckWsServer = undefined;
    }
    if (displaySynchronizer) {
      displaySynchronizer.dispose();
      displaySynchronizer = undefined;
    }
    if (httpServer) {
      httpServer.closeAllConnections();
      httpServer.close();
      httpServer = undefined;
    }
    tokenManager.clear();
  }

  function isListening(): boolean {
    return httpServer !== undefined;
  }

  function getConnectedClientCount(): number {
    return streamDeckClients.size + memberSocketsAcceptedHere.size;
  }

  function handleWindowFocused(windowId: string): void {
    if (!displaySynchronizer) return;
    log(`[Front] Focus: ${windowId}`);
    displaySynchronizer.handleFocusChanged({ refreshStreamDeck: true });
  }

  function handleWindowBlurred(windowId: string): void {
    if (!displaySynchronizer) return;
    log(`[Front] Blur: ${windowId}`);
    displaySynchronizer.handleFocusChanged({ refreshStreamDeck: false });
  }

  function handleWindowChanged(windowId: string): void {
    if (!displaySynchronizer) return;
    if (windowId !== windowHub.focusedWindowId()) return;
    displaySynchronizer.handleFocusedWindowContentChanged();
  }

  function handleWindowRemoved(_windowId: string, wasFocused: boolean): void {
    if (!displaySynchronizer) return;
    if (!wasFocused) return;
    displaySynchronizer.handleFocusChanged({ refreshStreamDeck: true });
  }

  function handleTaskComplete(windowId: string, providerScopedScriptId: string, result: TaskResult): void {
    notifyStreamDeck({
      type: "taskComplete",
      slotDataId: `${windowId}:${providerScopedScriptId}`,
      result,
    });
  }

  function startWebSocketServers(listeningHttpServer: http.Server, listeningDisplaySynchronizer: DisplaySynchronizer): void {
    const newMemberWsServer = new WebSocketServer({ noServer: true });
    const newStreamDeckWsServer = new WebSocketServer({ noServer: true });
    memberWsServer = newMemberWsServer;
    streamDeckWsServer = newStreamDeckWsServer;

    listeningHttpServer.on("upgrade", (request, socket, head) => {
      const pathname = new URL(request.url || "/", `http://${request.headers.host}`).pathname;

      if (pathname === "/ws/internal") {
        newMemberWsServer.handleUpgrade(request, socket, head, (ws) => {
          newMemberWsServer.emit("connection", ws, request);
        });
      } else if (pathname === "/ws") {
        newStreamDeckWsServer.handleUpgrade(request, socket, head, (ws) => {
          newStreamDeckWsServer.emit("connection", ws, request);
        });
      } else {
        socket.destroy();
      }
    });

    newMemberWsServer.on("connection", (memberSocket: WebSocket) => {
      log("[Front] New member connection");
      memberSocketsAcceptedHere.add(memberSocket);
      memberSocket.on("close", () => {
        memberSocketsAcceptedHere.delete(memberSocket);
      });
      windowHub.attachMemberSocket(memberSocket);
    });

    newStreamDeckWsServer.on("connection", async (streamDeckClient: WebSocket) => {
      log("[Front] New Stream Deck connection");
      streamDeckClients.add(streamDeckClient);

      streamDeckClient.on("close", () => {
        log("[Front] Stream Deck disconnected");
        streamDeckClients.delete(streamDeckClient);
      });

      streamDeckClient.on("error", (err) => {
        log(`[Front] Stream Deck socket error: ${err.message}`);
      });

      const slots = await listeningDisplaySynchronizer.fetchSlotsOfFocusedWindow();
      if (streamDeckClient.readyState !== WebSocket.OPEN) return;
      const shouldActivate = slots.length > 0;
      if (shouldActivate) {
        log(`[Front] Sending initial activate to new client`);
        streamDeckClient.send(JSON.stringify({ type: "activate" }));
      }
      streamDeckClient.send(JSON.stringify({ type: "refresh" }));
    });
  }

  function notifyStreamDeck(message: StreamDeckMessage): void {
    const data = JSON.stringify(message);
    for (const streamDeckClient of streamDeckClients) {
      if (streamDeckClient.readyState === WebSocket.OPEN) {
        streamDeckClient.send(data);
      }
    }
  }

  async function handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", `http://${req.headers.host}`);
    res.setHeader("Content-Type", "application/json");

    try {
      if (url.pathname === "/handshake" && req.method === "GET") {
        handleHandshake(res);
      } else if (url.pathname === "/list" && req.method === "GET") {
        if (!validateRequest(req, res)) return;
        await handleList(res);
      } else if (url.pathname === "/run" && req.method === "POST") {
        if (!validateRequest(req, res)) return;
        await handleRun(req, res);
      } else if (url.pathname === "/cancel" && req.method === "POST") {
        if (!validateRequest(req, res)) return;
        await handleCancel(req, res);
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "Not found" }));
      }
    } catch (err) {
      log(`[Front] Error handling request: ${err}`);
      res.statusCode = 500;
      res.end(JSON.stringify({ error: "Internal server error" }));
    }
  }

  function validateRequest(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    const token = extractBearerToken(req.headers.authorization);
    if (!token || !tokenManager.validate(token)) {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return false;
    }
    return true;
  }

  function handleHandshake(res: http.ServerResponse): void {
    const token = tokenManager.generate();
    res.end(JSON.stringify({ token }));
  }

  async function handleList(res: http.ServerResponse): Promise<void> {
    const items = displaySynchronizer ? await displaySynchronizer.fetchSlotsOfFocusedWindow() : [];
    res.end(JSON.stringify({ items }));
  }

  async function handleRun(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await readRequestBody(req);
    try {
      const { slotDataId } = JSON.parse(body) as { slotDataId: string };
      const result = await windowHub.runCommand(slotDataId);
      res.end(JSON.stringify(result));
    } catch {
      res.statusCode = 400;
      res.end(JSON.stringify({ success: false, message: "Invalid request" }));
    }
  }

  async function handleCancel(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await readRequestBody(req);
    try {
      const { slotDataId } = JSON.parse(body) as { slotDataId: string };
      const result = await windowHub.cancelCommand(slotDataId);
      res.end(JSON.stringify(result));
    } catch {
      res.statusCode = 400;
      res.end(JSON.stringify({ success: false, message: "Invalid request" }));
    }
  }

  return {
    start,
    stop,
    isListening,
    getConnectedClientCount,
    handleWindowFocused,
    handleWindowBlurred,
    handleWindowChanged,
    handleWindowRemoved,
    handleTaskComplete,
  };
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}
