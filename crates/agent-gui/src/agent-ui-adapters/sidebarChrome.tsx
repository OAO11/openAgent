import iconSimpleUrl from "../../src-tauri/icons/icon-simple.png";
import { AppUpdateButton } from "../components/AppUpdateButton";

import type { AppUpdateController } from "../lib/appUpdates";

export function DesktopSidebarBrand() {
  return (
    <div className="flex min-w-0 -translate-y-0.5 items-center gap-2">
      <img
        src={iconSimpleUrl}
        alt=""
        aria-hidden="true"
        draggable={false}
        className="size-8 shrink-0 select-none rounded-xl object-contain"
      />
      <div className="min-w-0 truncate font-semibold tracking-tight">openAgent</div>
    </div>
  );
}

export function DesktopSidebarUpdate({ appUpdate }: { appUpdate?: AppUpdateController }) {
  return appUpdate?.showUpdateButton ? <AppUpdateButton appUpdate={appUpdate} iconOnly /> : null;
}
