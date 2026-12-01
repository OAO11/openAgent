import { detectSystemLocale } from "@liveagent/ui/i18n/hostTranslations";
import { CHAT_PAGE_TRANSLATIONS } from "./chatPageTranslations";

// Service errors are created outside the React locale context.
export function chatServiceMessages() {
  try {
    const locale: unknown = JSON.parse(localStorage.getItem("liveagent.ui-settings.v1") ?? "null")?.locale;
    if (locale === "zh-CN" || locale === "en-US") return CHAT_PAGE_TRANSLATIONS[locale];
  } catch {
    // Storage can be unavailable in a restricted WebView.
  }
  return CHAT_PAGE_TRANSLATIONS[detectSystemLocale()];
}
