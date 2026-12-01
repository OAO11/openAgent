import type { ConversationMentionReference } from "@liveagent/ui/lib/chat/mentionReferences";
import type { PendingUploadedFile } from "@liveagent/ui/lib/chat/uploadedFiles";
import { type MutableRefObject, useCallback, useRef } from "react";
import type { HistoryMessageRef } from "../../../lib/chat/conversation/conversationState";
import { createTextComposerDraft } from "../composer/composerDraftText";
import type { SendChatAction } from "../gateway/gatewayBridgeTypes";

type UseEditResendParams = {
  isSending: boolean;
  isConversationHydrating: boolean;
  isConversationHydrationFailed: boolean;
  currentConversationIdRef: MutableRefObject<string>;
  onError: (error: unknown) => void;
  sendActionRef: MutableRefObject<SendChatAction>;
};

export function useEditResend(params: UseEditResendParams) {
  const {
    isSending,
    isConversationHydrating,
    isConversationHydrationFailed,
    currentConversationIdRef,
    onError,
    sendActionRef,
  } = params;
  const editResendInFlightRef = useRef(false);

  const handleResendFromEdit = useCallback(
    async (
      messageRef: HistoryMessageRef,
      text: string,
      uploadedFiles: PendingUploadedFile[],
      referencedConversations: ConversationMentionReference[],
    ) => {
      if (
        editResendInFlightRef.current ||
        isSending ||
        isConversationHydrating ||
        isConversationHydrationFailed
      ) {
        return;
      }
      const normalized = text.trim();
      if (!normalized && uploadedFiles.length === 0) return;

      const conversationId = currentConversationIdRef.current.trim();
      if (!conversationId) return;
      editResendInFlightRef.current = true;
      try {
        // Edit-resend rewrites the current conversation in place: the send
        // preflight replaces history from messageRef before the run starts.
        // A false result says the run didn't start, not whether the edit committed.
        // The send preflight already reports its specific failure to the conversation.
        await sendActionRef.current({
          textOverride: normalized,
          composerDraftOverride: createTextComposerDraft(normalized, referencedConversations),
          uploadedFilesOverride: uploadedFiles,
          conversationIdOverride: conversationId,
          editResendBaseMessageRef: messageRef,
        });
      } catch (error) {
        onError(error);
      } finally {
        editResendInFlightRef.current = false;
      }
    },
    [
      currentConversationIdRef,
      isConversationHydrationFailed,
      isConversationHydrating,
      isSending,
      onError,
      sendActionRef,
    ],
  );

  return { handleResendFromEdit };
}
