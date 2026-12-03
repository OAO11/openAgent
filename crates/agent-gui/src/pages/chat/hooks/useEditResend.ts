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
  const editResendInFlightRef = useRef<symbol | null>(null);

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
        return false;
      }
      const normalized = text.trim();
      if (!normalized && uploadedFiles.length === 0) return false;

      const conversationId = currentConversationIdRef.current.trim();
      if (!conversationId) return false;
      const submission = Symbol("edit-resend");
      editResendInFlightRef.current = submission;
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (started: boolean) => {
          if (settled) return;
          settled = true;
          if (editResendInFlightRef.current === submission) {
            editResendInFlightRef.current = null;
          }
          resolve(started);
        };
        // The edit lock owns preflight only. The normal run state owns the
        // generation, including Stop; an old send promise must not block edits.
        void Promise.resolve()
          .then(() =>
            sendActionRef.current({
              textOverride: normalized,
              composerDraftOverride: createTextComposerDraft(normalized, referencedConversations),
              uploadedFilesOverride: uploadedFiles,
              conversationIdOverride: conversationId,
              editResendBaseMessageRef: messageRef,
              beforeRuntimeStart: async () => {
                finish(true);
              },
            }),
          )
          .then(finish, (error) => {
            onError(error);
            finish(false);
          });
      });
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
