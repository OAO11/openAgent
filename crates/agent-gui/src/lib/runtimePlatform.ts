export const RUNTIME_PLATFORM = "windows";

// The desktop host is fixed even when its UI is opened by a different browser.
export function inferRuntimePlatform(): string {
  return RUNTIME_PLATFORM;
}
