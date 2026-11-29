import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const source = await readFile(new URL("../../src-tauri/src/lib.rs", import.meta.url), "utf8");

test("native exit requests do not wait for a WebView confirmation event", () => {
  const request = source.slice(source.indexOf("fn request_app_exit("), source.indexOf("fn configure_system_tray("));
  assert.doesNotMatch(request, /app\.emit\(\s*TERMINAL_EXIT_REQUESTED_EVENT/);
  assert.match(request, /AsyncMessageDialog/);
  assert.match(request, /ExitConfirmation/);
  assert.match(request, /close_all/);
});

test("window, tray and runtime exit share the native confirmation path", () => {
  assert.match(source, /AppAction::Quit[\s\S]*?request_app_exit/);
  const exit = source.slice(source.indexOf("tauri::RunEvent::ExitRequested"), source.indexOf("tauri::RunEvent::Exit =>"));
  assert.match(exit, /api\.prevent_exit\(\)/);
  assert.match(exit, /request_app_exit/);
  assert.doesNotMatch(exit, /TERMINAL_EXIT_REQUESTED_EVENT/);
});
