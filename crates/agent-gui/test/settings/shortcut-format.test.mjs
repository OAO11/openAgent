import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { createTsModuleLoader } from "../helpers/load-ts-module.mjs";
import { completeSharedTranslations } from "../helpers/translation-namespaces.mjs";

// The shared shortcut formatter in agent-ui lib/shortcuts/shortcutKeys.ts: every
// Kbd cap, tooltip, menu hint and settings row reads its label from here.
const loader = createTsModuleLoader();
const keys = loader.loadModule("@liveagent/ui/lib/shortcuts/shortcutKeys.ts");
test("Windows spell modifiers out as Ctrl+Shift+Alt+Win", () => {
  assert.deepEqual(keys.shortcutDisplayTokens("Mod+Shift+KeyO"), ["Ctrl", "Shift", "O"]);
  assert.equal(keys.formatShortcutLabel("Mod+Shift+KeyO"), "Ctrl+Shift+O");
  assert.equal(keys.formatShortcutLabel("Super+Alt+Shift+Ctrl+KeyK"), "Ctrl+Shift+Alt+Win+K");
  assert.equal(keys.formatShortcutLabel("Mod+Alt+BracketRight"), "Ctrl+Alt+]");
});

test("Mod resolves to Ctrl while explicit Windows-key chords keep Win and Meta", () => {
  assert.equal(keys.formatShortcutLabel("Mod+KeyB"), "Ctrl+B");
  for (const name of ["Win", "Meta", "Super"]) {
    assert.equal(keys.formatShortcutLabel(`${name}+KeyB`), "Win+B");
    assert.equal(keys.shortcutAriaKeys(`${name}+KeyB`), "Meta+B");
  }
});

test("special keys share one name table", () => {
  const cases = [
    ["Enter", "Enter"],
    ["Return", "Enter"],
    ["Mod+Enter", "Ctrl+Enter"],
    ["Shift+Enter", "Shift+Enter"],
    ["Escape", "Esc"],
    ["Esc", "Esc"],
    ["Tab", "Tab"],
    ["Shift+Tab", "Shift+Tab"],
    ["Space", "Space"],
    ["Backspace", "Backspace"],
    ["Delete", "Del"],
    ["ArrowUp", "↑"],
    ["ArrowDown", "↓"],
    ["Alt+ArrowLeft", "Alt+←"],
    ["Alt+ArrowRight", "Alt+→"],
    ["PageUp", "PgUp"],
    ["F5", "F5"],
    ["Mod+Comma", "Ctrl+,"],
    ["Mod+Slash", "Ctrl+/"],
    ["Digit1", "1"],
    ["Numpad1", "Num 1"],
    ["NumpadAdd", "Num +"],
  ];
  for (const [chord, label] of cases) {
    assert.equal(keys.formatShortcutLabel(chord), label, chord);
  }
});

test("plain labels, the plus key and empty chords", () => {
  assert.equal(keys.formatShortcutLabel("d"), "D");
  assert.equal(keys.formatShortcutLabel("/"), "/");
  assert.equal(keys.formatShortcutLabel("Ctrl++"), "Ctrl++");
  assert.deepEqual(keys.shortcutDisplayTokens(""), []);
  // A recording draft holds modifiers only.
  assert.deepEqual(keys.shortcutDisplayTokens("Ctrl+Shift+Super"), ["Ctrl", "Shift", "Win"]);
});

test("single-token helpers match the chord formatter", () => {
  assert.equal(keys.shortcutModifierDisplayLabel("Super"), "Win");
  assert.equal(keys.shortcutKeyDisplayLabel("Enter"), "Enter");
  assert.deepEqual(keys.parseShortcutChord("Shift+Mod+KeyO"), {
    modifiers: ["Ctrl", "Shift"],
    key: "KeyO",
  });
});

test("aria-keyshortcuts values use DOM key names", () => {
  assert.equal(keys.shortcutAriaKeys("Mod+KeyB"), "Control+B");
  assert.equal(keys.shortcutAriaKeys("Mod+Shift+Slash"), "Control+Shift+/");
  assert.equal(keys.shortcutAriaKeys("Alt+ArrowUp"), "Alt+ArrowUp");
});


test("display formatting never changes how a chord matches", () => {
  // resolveAccelerator (used for matching and conflict checks) keeps its strict syntax.
  assert.equal(keys.resolveAccelerator("Shift+Mod+KeyO"), "Ctrl+Shift+KeyO");
});

test("no surface hand-builds a shortcut label", () => {
  const read = (relative) => fs.readFileSync(new URL(relative, import.meta.url), "utf8");
  const surfaces = [
    "../../src/pages/settings/GlobalShortcutsSection.tsx",
    "../../../agent-ui/src/components/chat/ConversationSearchDialog.tsx",
    "../../../agent-ui/src/components/chat/ToolApprovalBar.tsx",
    "../../../agent-ui/src/components/chat/TranscriptFindBar.tsx",
    "../../../agent-ui/src/components/chat/ComposerGoalBar.tsx",
    "../../../agent-ui/src/components/project-tools/git-review/CommitComposer.tsx",
    "../../../agent-ui/src/components/project-tools/git-review/DiffView.tsx",
    "../../../agent-ui/src/components/workspace-editor/SftpPathNavigator.tsx",
    "../../../agent-ui/src/components/workspace-editor/WorkspaceCodeEditorOverlay.tsx",
    "../../../agent-ui/src/pages/chat/ChatComposerBar.tsx",
    "../../../agent-ui/src/pages/planning/PlanningToolbar.tsx",
    "../../../agent-ui/src/pages/planning/ShortcutHelp.tsx",
    "../../../agent-ui/src/pages/settings/SettingsShell.tsx",
    "../../../agent-ui/src/pages/settings/ShortcutCommandsSection.tsx",
  ];
  for (const file of surfaces) {
    const code = read(file)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    assert.doesNotMatch(code, /[⌘⌥⇧⌃↩↵]/, `${file}: modifier glyph outside the formatter`);
    assert.doesNotMatch(code, /: "Ctrl"|(Ctrl|Cmd) \+ |["'`]Cmd\b/, `${file}: hand-written modifier label`);
    assert.doesNotMatch(code, /<kbd\b/, `${file}: raw <kbd>`);
    assert.doesNotMatch(code, /formatShortcutText|globalShortcutDisplayToken/, file);
  }
  const tables = completeSharedTranslations(createTsModuleLoader());
  for (const locale of ["en-US", "zh-CN"]) {
    for (const key of [
      "chat.goalBar.editHint",
      "chat.find.previous",
      "chat.find.next",
      "chat.find.close",
      "chat.safety.cycleShortcut",
      "projectTools.gitReview.lineComments.saveHint",
      "workspaceSftp.pathKeyboardHint",
    ]) {
      const line = tables[locale][key];
      assert.match(line, /\{(keys|save|select)\}/, `${locale} ${key} takes formatted keys`);
      assert.doesNotMatch(line, /Ctrl|⌘|Enter|Esc|Shift/, `${locale} ${key}`);
    }
  }
});
