/** Desktop chat page status messages. */
export const CHAT_PAGE_TRANSLATIONS = {
  "zh-CN": {
    "chat.previousTurnStillRunning": "该会话上一轮仍在运行。请停止正在运行的任务后重新发送。",
    "chat.editCommitted": "编辑已提交，但未能加载更新后的历史。请重新加载会话后再继续。",
    "chat.editUnknown": "无法确认编辑是否已提交。请先重新加载会话，核对历史后再继续。",
    "chat.editResendNotStarted": "编辑重发未启动。请重新加载会话并核对历史。",
    "chat.checkpointConflict": "文件冲突：{path}",
    "chat.checkpointFailed": "处理失败：{path}",
    "chat.checkpointRollbackFailed": "回滚失败：{path}",
    "chat.checkpointRewindFailed": "检查点回退失败（HTTP {status}）。",
    "chat.hydrating": "正在加载会话，请稍候...",
    "chat.hydrationFailed": "当前会话加载失败，请重新打开会话...",
    "chat.checkpointRewindUnsupported":
      "K-brain 模式尚不支持文件检查点回退；文件修改由后端工具执行。",
  },
  "en-US": {
    "chat.previousTurnStillRunning": "The previous turn is still running. Stop it before sending again.",
    "chat.editCommitted": "The edit was committed, but the updated history could not be loaded. Reload the conversation before continuing.",
    "chat.editUnknown": "It is unclear whether the edit was committed. Reload the conversation and check its history before continuing.",
    "chat.editResendNotStarted": "The edited message was not resent. Reload the conversation and check its history.",
    "chat.checkpointConflict": "Conflict: {path}",
    "chat.checkpointFailed": "Failed: {path}",
    "chat.checkpointRollbackFailed": "Rollback failed: {path}",
    "chat.checkpointRewindFailed": "Checkpoint rewind failed (HTTP {status}).",
    "chat.hydrating": "Loading the conversation, please wait...",
    "chat.hydrationFailed": "This conversation failed to load. Please reopen it...",
    "chat.checkpointRewindUnsupported":
      "File checkpoint rewind is not supported in K-brain mode; file changes are executed by backend tools.",
  },
} as const satisfies Record<"zh-CN" | "en-US", Record<string, string>>;
