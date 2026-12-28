import { createLeader, type Leader } from "./leader";
import { createWslLeader } from "./wsl-leader";
import { createFollower, type Follower } from "./follower";
import type { ProviderRegistry } from "./provider-registry";
import { log } from "./log";

const FIRST_RETRY_DELAY_MS = 200;
const MAX_RETRY_DELAY_MS = 5000;
const RETRY_DELAY_GROWTH_RATE = 1.5;
const PORT_UNAVAILABLE_NOTICE_AFTER_MS = 5000;
const MAX_RE_ELECTION_START_DELAY_MS = 500;

export type WindowEnvironment = "wsl" | "windowsLocal" | "other";

export interface WindowRoleManagerConfig {
  port: number;
  windowId: string;
  windowEnvironment: WindowEnvironment;
  providerRegistry: ProviderRegistry;
  isWindowFocused: () => boolean;
  onPortUnavailable: (unavailablePort: number) => void;
}

export interface WindowRoleManager {
  start: () => void;
  stop: () => void;
  notifyCurrentFocusState: () => Promise<void>;
}

interface RoleAttempt {
  roleName: string;
  run: () => Promise<void>;
}

export function createWindowRoleManager(config: WindowRoleManagerConfig): WindowRoleManager {
  const { port, windowId, windowEnvironment, providerRegistry, isWindowFocused, onPortUnavailable } = config;
  const wslLeaderPort = port + 1;
  const electionPort = windowEnvironment === "wsl" ? wslLeaderPort : port;

  let selfAsLeader: Leader | undefined;
  let selfAsFollower: Follower | undefined;
  let stopped = false;
  let electionRunning = false;
  let portUnavailableNoticeShown = false;

  function start(): void {
    void runElection(0);
  }

  function stop(): void {
    stopped = true;
    if (selfAsLeader) {
      selfAsLeader.stop();
      selfAsLeader = undefined;
    }
    if (selfAsFollower) {
      selfAsFollower.stop();
      selfAsFollower = undefined;
    }
  }

  async function notifyCurrentFocusState(): Promise<void> {
    try {
      if (isWindowFocused()) {
        if (selfAsFollower) {
          selfAsFollower.notifyFocus();
        } else if (selfAsLeader) {
          await selfAsLeader.notifyFocus(windowId);
        }
      } else {
        if (selfAsFollower) {
          selfAsFollower.notifyBlur();
        } else if (selfAsLeader) {
          await selfAsLeader.notifyBlur(windowId);
        }
      }
    } catch (err) {
      log(`[Role] Failed to notify focus state: ${describeError(err)}`);
    }
  }

  async function becomeLeader(): Promise<void> {
    const newLeader =
      windowEnvironment === "wsl"
        ? createWslLeader({
            hubPort: wslLeaderPort,
            frontPort: port,
            ownWindowId: windowId,
            providerRegistry,
          })
        : createLeader({
            port,
            ownWindowId: windowId,
            providerRegistry,
            wslLeaderPort: windowEnvironment === "windowsLocal" ? wslLeaderPort : undefined,
          });
    await newLeader.start();
    if (stopped) {
      newLeader.stop();
      return;
    }
    selfAsLeader = newLeader;
    log(`[Role] Became leader`);
  }

  async function becomeFollower(): Promise<void> {
    const newFollower = createFollower({
      port: electionPort,
      windowId,
      onDisconnect: handleLeaderDisconnect,
      providerRegistry,
    });
    await newFollower.connect();
    if (stopped) {
      newFollower.stop();
      return;
    }
    selfAsFollower = newFollower;
    log(`[Role] Became follower`);
  }

  function handleLeaderDisconnect(): void {
    selfAsFollower = undefined;
    log(`[Role] Leader disconnected, starting re-election`);
    void runElection(Math.random() * MAX_RE_ELECTION_START_DELAY_MS);
  }

  async function runElection(startDelayMs: number): Promise<void> {
    if (electionRunning || stopped) return;
    electionRunning = true;

    const roleAttemptsInOrder: RoleAttempt[] = [
      { roleName: "leader", run: becomeLeader },
      { roleName: "follower", run: becomeFollower },
    ];

    try {
      await waitFor(startDelayMs);

      const electionStartedAt = Date.now();
      let retryDelayMs = FIRST_RETRY_DELAY_MS;
      let lastLoggedFailureSummary: string | undefined;

      while (!stopped) {
        const failureReasons: string[] = [];
        let roleTaken = false;

        for (const roleAttempt of roleAttemptsInOrder) {
          if (stopped) return;
          try {
            await roleAttempt.run();
            roleTaken = true;
            break;
          } catch (err) {
            failureReasons.push(`${roleAttempt.roleName}: ${describeError(err)}`);
          }
        }

        if (stopped) return;

        if (roleTaken) {
          await notifyCurrentFocusState();
          return;
        }

        const failureSummary = failureReasons.join(" / ");
        if (failureSummary !== lastLoggedFailureSummary) {
          log(`[Role] Could not take a role, retrying (${failureSummary})`);
          lastLoggedFailureSummary = failureSummary;
        }

        if (!portUnavailableNoticeShown && Date.now() - electionStartedAt >= PORT_UNAVAILABLE_NOTICE_AFTER_MS) {
          portUnavailableNoticeShown = true;
          log(`[Role] Port ${electionPort} has been unavailable for ${PORT_UNAVAILABLE_NOTICE_AFTER_MS}ms, notifying user`);
          onPortUnavailable(electionPort);
        }

        await waitFor(retryDelayMs);
        retryDelayMs = Math.min(retryDelayMs * RETRY_DELAY_GROWTH_RATE, MAX_RETRY_DELAY_MS);
      }
    } finally {
      electionRunning = false;
    }
  }

  return {
    start,
    stop,
    notifyCurrentFocusState,
  };
}

function waitFor(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
