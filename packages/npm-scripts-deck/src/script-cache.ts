import * as vscode from "vscode";
import { createSlotSvg, type ProviderNotifiers, type SlotData } from "vscode-streamdeck-integration";
import type { NsDeckRegistry, NsDeckEntry, NsDeckStyleRule } from "./ns-deck-registry.js";
import { findNearestPackageJson, getWorkspaceRootPackageJson } from "./package-json-locator.js";
import { getIconPathsForScript, getIconPathsByName, getColorForScript } from "./script-style.js";

function matchesStyleRule(scriptName: string, rule: NsDeckStyleRule): boolean {
  const pattern = rule.match;
  if (pattern.startsWith("/") && pattern.endsWith("/")) {
    const regexBody = pattern.slice(1, -1);
    try {
      return new RegExp(regexBody).test(scriptName);
    } catch {
      return false;
    }
  }
  return scriptName === pattern;
}

type NsDeckStylePropertyName = Exclude<keyof NsDeckStyleRule, "match">;

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function findFirstSpecifiedStyleValue(
  scriptName: string,
  styles: NsDeckStyleRule[] | undefined,
  propertyName: NsDeckStylePropertyName,
  isSpecifiedValue: (value: unknown) => value is string
): string | undefined {
  if (!styles) return undefined;
  for (const rule of styles) {
    const value: unknown = rule[propertyName];
    if (isSpecifiedValue(value) && matchesStyleRule(scriptName, rule)) {
      return value;
    }
  }
  return undefined;
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function splitByGraphemeCount(text: string, maxGraphemeCount: number): string[] {
  const graphemes = Array.from(graphemeSegmenter.segment(text), ({ segment }) => segment);
  const lines: string[] = [];
  for (let i = 0; i < graphemes.length; i += maxGraphemeCount) {
    lines.push(graphemes.slice(i, i + maxGraphemeCount).join(""));
  }
  return lines;
}

interface SlotTextLayout {
  lines: string[];
  textAlign: "center" | "left";
}

function splitAtExplicitLineBreaks(title: string): SlotTextLayout {
  return { lines: title.split("\n"), textAlign: "center" };
}

function splitBySeparatorSetting(text: string, separator: string | false): SlotTextLayout {
  if (text === "") {
    return { lines: [], textAlign: "center" };
  }
  if (separator === false) {
    const lines = splitByGraphemeCount(text, 7);
    return { lines, textAlign: lines.length === 1 ? "center" : "left" };
  }
  const parts = text.split(separator);
  return {
    lines: parts.map((part, index) => (index < parts.length - 1 ? `${part}${separator}` : part)),
    textAlign: "center",
  };
}

type ScriptSlot = Omit<SlotData, "status">;

interface CreateScriptCacheParams {
  notifiers: ProviderNotifiers;
  log: (message: string) => void;
  nsDeckRegistry: NsDeckRegistry;
}

interface ScriptCache {
  isActive(): boolean;
  getSlots(runningScriptIds: Set<string>): SlotData[];
  getCurrentPackageJson(): vscode.Uri | undefined;
  disposables: vscode.Disposable[];
}

export function createScriptCache({
  notifiers,
  log,
  nsDeckRegistry,
}: CreateScriptCacheParams): ScriptCache {
  let cachedScripts: ScriptSlot[] = [];
  let currentPackageJsonUri: vscode.Uri | undefined;
  let currentEntry: NsDeckEntry | undefined;
  const disposables: vscode.Disposable[] = [];

  async function loadScripts(): Promise<void> {
    if (!currentPackageJsonUri) {
      cachedScripts = [];
      notifiers.notifyChange();
      return;
    }

    try {
      const content = await vscode.workspace.fs.readFile(currentPackageJsonUri);
      const packageJson = JSON.parse(content.toString()) as { scripts?: Record<string, string> };
      const scripts = packageJson.scripts ?? {};

      const allowedScripts = currentEntry?.config.scripts;
      const scriptNames = allowedScripts ?? Object.keys(scripts);

      const styles = currentEntry?.config.styles;
      const separator = currentEntry?.config.separator ?? false;

      cachedScripts = scriptNames
        .filter((scriptName) => scriptName in scripts)
        .map((scriptName) => {
          const title = findFirstSpecifiedStyleValue(scriptName, styles, "title", isString);
          const { lines, textAlign } =
            title !== undefined && title.includes("\n")
              ? splitAtExplicitLineBreaks(title)
              : splitBySeparatorSetting(title ?? scriptName, separator);

          const textColor =
            findFirstSpecifiedStyleValue(scriptName, styles, "textColor", isNonEmptyString) ??
            getColorForScript(scriptName);
          const iconName = findFirstSpecifiedStyleValue(scriptName, styles, "icon", isNonEmptyString);
          const iconPaths =
            (iconName !== undefined ? getIconPathsByName(iconName) : undefined) ?? getIconPathsForScript(scriptName);
          return {
            scriptId: scriptName,
            svg: createSlotSvg({
              iconPaths,
              lines,
              textColor,
              textAlign,
              iconGlow: true,
            }),
          };
        });

      log(`[NPM Scripts] Loaded ${cachedScripts.length} scripts from ${currentPackageJsonUri.fsPath}`);
      notifiers.notifyChange();
    } catch (err) {
      log(`[NPM Scripts] Failed to load scripts: ${err}`);
      cachedScripts = [];
      notifiers.notifyChange();
    }
  }

  async function updateFromActiveEditorWithRegistry(): Promise<boolean> {
    const activeEditor = vscode.window.activeTextEditor;
    if (!activeEditor) {
      return false;
    }

    const fileUri = activeEditor.document.uri;
    if (fileUri.scheme !== "file") {
      return false;
    }

    const entry = nsDeckRegistry.findByActiveFile(fileUri);
    if (!entry) {
      currentPackageJsonUri = undefined;
      currentEntry = undefined;
      cachedScripts = [];
      notifiers.notifyChange();
      return false;
    }

    if (currentEntry && entry.configUri.toString() === currentEntry.configUri.toString()) {
      return true;
    }

    currentEntry = entry;
    currentPackageJsonUri = entry.packageJsonUri;
    log(`[NPM Scripts] Switched to ${entry.packageJsonUri.fsPath} (via ns-deck.json)`);
    await loadScripts();
    return true;
  }

  async function updateFromActiveEditorLegacy(): Promise<boolean> {
    const activeEditor = vscode.window.activeTextEditor;
    if (!activeEditor) {
      return false;
    }

    const fileUri = activeEditor.document.uri;
    if (fileUri.scheme !== "file") {
      return false;
    }

    const packageJsonUri = await findNearestPackageJson(fileUri);
    if (!packageJsonUri) {
      return false;
    }

    if (currentPackageJsonUri && packageJsonUri.toString() === currentPackageJsonUri.toString()) {
      return true;
    }

    currentEntry = undefined;
    currentPackageJsonUri = packageJsonUri;
    log(`[NPM Scripts] Switched to ${packageJsonUri.fsPath}`);
    await loadScripts();
    return true;
  }

  async function updateFromActiveEditor(): Promise<boolean> {
    if (nsDeckRegistry.hasAnyConfig()) {
      return updateFromActiveEditorWithRegistry();
    }
    return updateFromActiveEditorLegacy();
  }

  function loadWorkspaceRootPackageJson(): void {
    const workspaceRoot = getWorkspaceRootPackageJson();
    if (!workspaceRoot) {
      cachedScripts = [];
      notifiers.notifyChange();
      return;
    }

    currentEntry = undefined;
    currentPackageJsonUri = workspaceRoot;
    log(`[NPM Scripts] Using workspace root: ${workspaceRoot.fsPath}`);
    loadScripts();
  }

  function handlePackageJsonChange(uri: vscode.Uri): void {
    if (currentPackageJsonUri && uri.toString() === currentPackageJsonUri.toString()) {
      loadScripts();
    }
  }

  const fileWatcher = vscode.workspace.createFileSystemWatcher("**/package.json");
  disposables.push(fileWatcher);
  disposables.push(fileWatcher.onDidChange(handlePackageJsonChange));
  disposables.push(fileWatcher.onDidCreate(handlePackageJsonChange));
  disposables.push(fileWatcher.onDidDelete(handlePackageJsonChange));

  disposables.push(
    vscode.window.onDidChangeActiveTextEditor(() => {
      updateFromActiveEditor();
    })
  );

  disposables.push(
    nsDeckRegistry.onDidChange(() => {
      log(`[NPM Scripts] NsDeckRegistry changed, re-evaluating...`);
      currentEntry = undefined;
      updateFromActiveEditor().then((found) => {
        if (!found && !nsDeckRegistry.hasAnyConfig()) {
          loadWorkspaceRootPackageJson();
        }
      });
    })
  );

  updateFromActiveEditor().then((found) => {
    if (!found && !nsDeckRegistry.hasAnyConfig()) {
      loadWorkspaceRootPackageJson();
    }
  });

  function isActive(): boolean {
    return cachedScripts.length > 0;
  }

  function getSlots(runningScriptIds: Set<string>): SlotData[] {
    return cachedScripts.map((slot) => ({
      ...slot,
      status: runningScriptIds.has(slot.scriptId) ? "running" : "idle",
    }));
  }

  function getCurrentPackageJson(): vscode.Uri | undefined {
    return currentPackageJsonUri;
  }

  return {
    isActive,
    getSlots,
    getCurrentPackageJson,
    disposables,
  };
}
