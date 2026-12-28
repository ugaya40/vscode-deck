import { WebSocket } from "ws";
import { log } from "./log";

const DIAL_INTERVAL_MS = 3000;
const DIAL_TIMEOUT_MS = 2000;

export interface WslLeaderDialerConfig {
  wslLeaderPort: number;
  onConnected: (wslLeaderSocket: WebSocket) => void;
}

export interface WslLeaderDialer {
  start: () => void;
  stop: () => void;
}

export function createWslLeaderDialer(config: WslLeaderDialerConfig): WslLeaderDialer {
  const { wslLeaderPort, onConnected } = config;

  let stopped = false;
  let dialTimer: ReturnType<typeof setTimeout> | undefined;
  let wslLeaderSocket: WebSocket | undefined;

  function start(): void {
    dial();
  }

  function stop(): void {
    stopped = true;
    if (dialTimer) {
      clearTimeout(dialTimer);
      dialTimer = undefined;
    }
    if (wslLeaderSocket) {
      wslLeaderSocket.terminate();
      wslLeaderSocket = undefined;
    }
  }

  function scheduleNextDial(): void {
    if (stopped || dialTimer) return;
    dialTimer = setTimeout(() => {
      dialTimer = undefined;
      dial();
    }, DIAL_INTERVAL_MS);
  }

  function dial(): void {
    if (stopped) return;

    const dialingSocket = new WebSocket(`ws://127.0.0.1:${wslLeaderPort}/ws/upstream`, {
      handshakeTimeout: DIAL_TIMEOUT_MS,
    });
    wslLeaderSocket = dialingSocket;
    let opened = false;

    dialingSocket.on("open", () => {
      opened = true;
      log(`[WslLeaderDialer] Connected to WSL leader on port ${wslLeaderPort}`);
      onConnected(dialingSocket);
    });

    dialingSocket.on("error", () => {});

    dialingSocket.on("close", () => {
      if (opened) {
        log(`[WslLeaderDialer] Connection to WSL leader closed`);
      }
      if (wslLeaderSocket === dialingSocket) {
        wslLeaderSocket = undefined;
      }
      scheduleNextDial();
    });
  }

  return { start, stop };
}
