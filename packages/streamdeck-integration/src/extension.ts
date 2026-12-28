import * as vscode from "vscode";
import { createProviderRegistry } from "./provider-registry";
import type { StreamDeckHostAPI } from "./provider-types";
import { createConfigManager, type ConfigManager } from "./config";
import { createWindowRoleManager, type WindowEnvironment, type WindowRoleManager } from "./window-role";
import { initLog, log } from "./log";

export type { SlotData, SlotStatus, CreateSlotSvgOptions, SlotProvider, SlotProviderFactory, SlotProviderFactoryResult, ProviderNotifiers, RunResult, CancelResult, TaskResult, TaskCompleteEvent, StreamDeckHostAPI } from "./provider-types";

let windowRoleManager: WindowRoleManager | undefined;
let configManager: ConfigManager | undefined;

export async function activate(
  context: vscode.ExtensionContext
): Promise<StreamDeckHostAPI> {
  initLog();

  const config = vscode.workspace.getConfiguration("streamdeck");
  const port = config.get<number>("port", 52375);
  const windowId = generateWindowId();
  const activeConfigManager = createConfigManager();
  configManager = activeConfigManager;
  const providerRegistry = createProviderRegistry(activeConfigManager);

  const windowEnvironment = detectWindowEnvironment();

  log(`[Extension] Starting with windowId: ${windowId} (environment: ${windowEnvironment})`);

  const activeWindowRoleManager = createWindowRoleManager({
    port,
    windowId,
    windowEnvironment,
    providerRegistry,
    isWindowFocused: () => vscode.window.state.focused,
    onPortUnavailable: (unavailablePort) => {
      void vscode.window.showErrorMessage(
        `Stream Deck Integration: Could not start or join the server on port ${unavailablePort}. Another application may be using this port. Change the port in settings (streamdeck.port) and in the VSCode Runner plugin settings on Stream Deck, then reload the window.`
      );
    },
  });
  windowRoleManager = activeWindowRoleManager;
  activeWindowRoleManager.start();

  context.subscriptions.push(
    vscode.window.onDidChangeWindowState(() => {
      void activeWindowRoleManager.notifyCurrentFocusState();
    })
  );

  return {
    registerProvider: (factory) => providerRegistry.register(factory),
  };
}

export function deactivate(): void {
  if (windowRoleManager) {
    windowRoleManager.stop();
    windowRoleManager = undefined;
  }
  if (configManager) {
    configManager.dispose();
    configManager = undefined;
  }
}

function detectWindowEnvironment(): WindowEnvironment {
  if (process.platform === "linux" && vscode.env.remoteName === "wsl") return "wsl";
  if (process.platform === "win32") return "windowsLocal";
  return "other";
}

function generateWindowId(): string {
  return `window-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
