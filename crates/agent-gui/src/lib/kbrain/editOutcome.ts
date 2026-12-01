import { chatServiceMessages } from "../../i18n/chatServiceMessages";

// Neither outcome is a rejected CAS write: retrying /edit could truncate history twice.
export class KBrainEditOutcomeError extends Error {
  constructor(readonly outcome: "unknown" | "committed", cause: unknown) {
    super(
      chatServiceMessages()[outcome === "committed" ? "chat.editCommitted" : "chat.editUnknown"],
      { cause },
    );
  }
}
