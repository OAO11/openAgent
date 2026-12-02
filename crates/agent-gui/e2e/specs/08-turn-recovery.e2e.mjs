import { $, $$, browser, expect } from "@wdio/globals";
import { byTestId, sendPrompt, TIMEOUTS, typePrompt, waitForAssistantText, waitForIdle } from "../support/app.mjs";
import { ports } from "../support/env.mjs";
import { replyFor } from "../support/fake-provider.mjs";

const resume = "[data-turn-error-continue]";
async function streamedRequests() {
  const response = await fetch(`http://127.0.0.1:${ports.provider}/__e2e/requests`);
  return (await response.json()).filter((r) => r.stream);
}

describe("failed-turn recovery", () => {
  it("continues in the same conversation and preserves an unsent draft", async () => {
    const prompt = "[e2e:interrupt] continue this turn";
    await sendPrompt(prompt);
    await waitForAssistantText("Partial reply before interruption.", TIMEOUTS.boot);
    await $(resume).waitForClickable({ timeout: TIMEOUTS.reply });
    const draft = "draft stays unsent";
    await typePrompt(draft);
    const fileName = "QA-unsent-recovery.txt";
    const composer = byTestId("chat-composer");
    await browser.execute((selector, name) => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File(["qa-private-attachment-content"], name, { type: "text/plain" }));
      document.querySelector(`${selector} [role="textbox"]`).dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    }, composer, fileName);
    await expect($(composer)).toHaveText(expect.stringContaining(fileName));
    await $(resume).click();
    await waitForIdle();
    let continuation;
    await browser.waitUntil(async () => {
      continuation = (await streamedRequests()).find((request) => request.followsInterruption && request.prompt !== prompt);
      return Boolean(continuation);
    }, { timeout: TIMEOUTS.reply });
    const prompts = (await streamedRequests()).map((request) => request.prompt);
    expect(prompts.filter((p) => p === prompt)).toHaveLength(1);
    expect(prompts).not.toContain(draft);
    expect((await streamedRequests()).some((request) => request.includesDraftAttachment)).toBe(false);
    await expect($(composer)).toHaveText(expect.stringContaining(fileName));
    await waitForAssistantText(replyFor(continuation.prompt));
    expect(await $$(byTestId("sidebar-conversation-title"))).toHaveLength(1);
    await expect($(`${byTestId("chat-composer")} [role="textbox"]`)).toHaveText(draft);
    await expect($(resume)).not.toBeExisting();
  });

  it("regenerates only when chosen explicitly", async () => {
    await $(byTestId("sidebar-new-conversation")).click();
    const prompt = "[e2e:interrupt] regenerate this turn";
    await sendPrompt(prompt);
    await waitForAssistantText("Partial reply before interruption.", TIMEOUTS.boot);
    await $(resume).waitForClickable({ timeout: TIMEOUTS.reply });
    await $("[data-turn-error-retry]").click();
    await waitForAssistantText(replyFor(prompt));
    await waitForIdle();
    expect((await streamedRequests()).filter((request) => request.prompt === prompt)).toHaveLength(2);
  });
});
