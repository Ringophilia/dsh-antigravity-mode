const LIFECYCLE_LABELS = {
  queued: "加入排队",
  started: "开始运行",
  question_asked: "等待用户回答",
  question_answered: "用户已回答",
  question_skipped: "用户跳过提问",
  question_resolved: "提问结束",
  retrying_connection: "重连代理",
  print_timeout: "超时截断",
  model_fallback: "模型回落",
  waiting_tree: "等待子进程树",
  finished: "结束",
};

function renderTaskDetailView({
  detail,
  detailError,
  cancelingId,
  outputViewer,
  copiedMsg,
  openExternalMsg,
  selectedFileKey,
  fileDiffCache,
  fileDiffLoading,
  fileDiffError,
  stepDiffs,
  openFile,
  onBack,
  onRefreshDetail,
  onCancelTask,
  onOpenOutputFile,
  onOpenOutputExternal,
  onCloseOutputViewer,
  onCopyText,
  onToggleFileDiff,
  onCloseFileDiff,
}) {
  const isRunning = detail.status === "running";
  const isQueued = detail.status === "queued";
  const isLive = isRunning || isQueued;
  const steps = Array.isArray(detail.recent_steps) ? detail.recent_steps : [];
  const fileChanges = Array.isArray(detail.file_changes) ? detail.file_changes : [];
  const fileSummary = summarizeTaskFileChanges(detail);
  const usageView = getTaskUsageView(detail);
  const stepsCount = Number(detail.total_steps || steps.length);
  const lifecycle = Array.isArray(detail.lifecycle_events) ? detail.lifecycle_events : [];
  const activeDiffKey = selectedFileKey ? `${detail.task_id}::${selectedFileKey}` : "";
  const selectedDiffEntry = activeDiffKey ? (fileDiffCache[activeDiffKey] || null) : null;
  const selectedFallbackMeta = selectedFileKey
    ? (fileChanges.find((fc) => fileChangeKey(fc) === selectedFileKey) || { path: selectedFileKey, rel_path: selectedFileKey })
    : null;

  return h(
    "div",
    { className: "dsh-agy-tasks-wrap", "data-tasks-page": "detail", "data-task-detail": detail.task_id },
    h(
      "div",
      { className: "dsh-agy-detail-header" },
      h(
        "div",
        { className: "dsh-agy-detail-title-group" },
        h(
          "button",
          {
            type: "button",
            className: "dsh-agy-mini-btn",
            "data-task-detail-back": "true",
            onClick: onBack,
          },
          "← 返回列表"
        ),
        h("span", { className: "dsh-agy-task-id-mono" }, detail.task_id),
        h("span", { className: statusPillClass(detail.status, detail.pending_question) }, taskStatusLabel(detail)),
        h("span", { className: "dsh-agy-badge" }, formatTaskModelShort(detail))
      ),
      h(
        "div",
        { className: "dsh-agy-head-actions" },
        copiedMsg ? h("span", { className: "dsh-agy-badge" }, copiedMsg) : null,
        openExternalMsg ? h("span", { className: "dsh-agy-badge" }, openExternalMsg) : null,
        h(
          "button",
          { type: "button", className: "dsh-agy-mini-btn", onClick: onRefreshDetail },
          "刷新"
        ),
        h(
          "button",
          {
            type: "button",
            className: "dsh-agy-mini-btn" + (outputViewer.open ? " active" : ""),
            "data-open-output-file": "true",
            onClick: () => onOpenOutputFile(detail),
          },
          outputViewer.loading ? "读取中…" : "打开完整输出文件"
        ),
        detail.full_output_path
          ? h(
              "button",
              {
                type: "button",
                className: "dsh-agy-mini-btn",
                "data-open-output-external": "true",
                onClick: () => onOpenOutputExternal(detail),
              },
              "本机打开"
            )
          : null,
        isLive
          ? h(
              "button",
              {
                type: "button",
                className: "dsh-agy-mini-btn danger",
                "data-task-detail-cancel": "true",
                disabled: cancelingId === detail.task_id,
                onClick: () => onCancelTask(detail.task_id),
              },
              cancelingId === detail.task_id ? "取消中…" : "取消任务"
            )
          : null
      )
    ),
    detailError ? h("div", { className: "dsh-agy-err" }, detailError) : null,
    isQueued
      ? h(
          "div",
          { className: "dsh-agy-queue-banner", "data-task-queue-info": "true" },
          h(
            "span",
            null,
            `当前排队位置：第 ${detail.queue_position || 1} 位 · ${detail.queued_reason === "file_conflict" ? "等待同文件写任务释放" : "等待并发槽位空闲"}`
          ),
          Array.isArray(detail.conflicting_files) && detail.conflicting_files.length > 0
            ? h("span", { className: "dsh-agy-toggle-sub" }, `等待文件：${detail.conflicting_files.join("、")}`)
            : null
        )
      : null,
    isRunning && detail.pending_question
      ? h(AntigravityQuestionCard, {
          pendingQuestion: detail.pending_question,
          sessionId: detail.dsh_session_id || "",
          onSubmitted: onRefreshDetail,
        })
      : null,
    h(
      "div",
      { className: "dsh-agy-meta-grid" },
      h("div", { className: "dsh-agy-meta-cell" }, h("span", { className: "dsh-agy-meta-k" }, "状态"), h("span", { className: "dsh-agy-meta-v" }, taskStatusLabel(detail))),
      h("div", { className: "dsh-agy-meta-cell" }, h("span", { className: "dsh-agy-meta-k" }, "模型"), h("span", { className: "dsh-agy-meta-v", title: detail.model || "" }, formatTaskModelShort(detail))),
      h("div", { className: "dsh-agy-meta-cell" }, h("span", { className: "dsh-agy-meta-k" }, "耗时"), h("span", { className: "dsh-agy-meta-v" }, formatDuration(taskElapsedSeconds(detail)))),
      h("div", { className: "dsh-agy-meta-cell" }, h("span", { className: "dsh-agy-meta-k" }, "步骤数"), h("span", { className: "dsh-agy-meta-v" }, `${stepsCount} 步`)),
      h("div", { className: "dsh-agy-meta-cell" }, h("span", { className: "dsh-agy-meta-k" }, "文件变更"), h("span", { className: "dsh-agy-meta-v" }, fileSummary.label)),
      h("div", { className: "dsh-agy-meta-cell" }, h("span", { className: "dsh-agy-meta-k" }, "总 Token（实际处理）"), h("span", { className: "dsh-agy-meta-v", "data-task-detail-tokens": "true", title: usageView.tooltip }, usageView.shortValue)),
      h("div", { className: "dsh-agy-meta-cell" }, h("span", { className: "dsh-agy-meta-k" }, "创建时间"), h("span", { className: "dsh-agy-meta-v" }, formatTaskTime(detail.created_at))),
      h("div", { className: "dsh-agy-meta-cell" }, h("span", { className: "dsh-agy-meta-k" }, "完成时间"), h("span", { className: "dsh-agy-meta-v" }, formatTaskTime(detail.completed_at)))
    ),
    renderTaskUsageDetailBlock(detail),
    h(
      "section",
      { className: "dsh-agy-panel-card" },
      h(
        "div",
        { className: "dsh-agy-head" },
        h("h3", null, "任务摘要与上下文"),
        h(
          "div",
          { className: "dsh-agy-head-actions" },
          detail.conversation_id
            ? h(
                "button",
                {
                  type: "button",
                  className: "dsh-agy-mini-btn",
                  onClick: () => onCopyText(detail.conversation_id, "会话 ID"),
                },
                "复制会话 ID"
              )
            : null,
          detail.full_output_path
            ? h(
                "button",
                {
                  type: "button",
                  className: "dsh-agy-mini-btn",
                  onClick: () => onCopyText(detail.full_output_path, "输出路径"),
                },
                "复制输出路径"
              )
            : null
        )
      ),
      h("div", { className: "dsh-agy-toggle-sub" }, detail.prompt_preview || "(无摘要)"),
      h("div", { className: "dsh-agy-toggle-sub" }, `工作区：${detail.workspace || "-"} · 会话：${detail.conversation_id || "-"}${detail.full_output_path ? ` · 输出文件：${detail.full_output_path}` : ""}`),
      detail.mask_persistence
        ? h("div", { className: "dsh-agy-purge-hint" }, "未脱敏直通任务：正文与 diff 仅在本机会话内可见，未写入持久化磁盘记录。")
        : null,
      detail.truncated_by_timeout
        ? h("div", { className: "dsh-agy-purge-hint" }, "该任务被 CLI 超时截断，结果不完整；已保留超时前的部分输出、步骤与 Token 用量。")
        : null,
      detail.model_fallback && detail.model_fallback.reason
        ? h("div", { className: "dsh-agy-toggle-sub" }, `模型回落：${detail.model_fallback.reason}`)
        : null,
      detail.error
        ? h("div", { className: "dsh-agy-err" }, detail.error, detail.hint ? ` · ${detail.hint}` : "")
        : null
    ),
    outputViewer.open
      ? h(
          "section",
          { className: "dsh-agy-output-viewer", "data-output-file-viewer": "true" },
          h(
            "div",
            { className: "dsh-agy-diff-head" },
            h(
              "div",
              { className: "dsh-agy-card-left" },
              h("span", { className: "dsh-agy-diff-kind-badge" }, "完整输出文件"),
              h("span", { className: "dsh-agy-act-target", title: outputViewer.data?.path || detail.full_output_path || "" }, outputViewer.data?.path || detail.full_output_path || `${detail.task_id}.md`)
            ),
            h(
              "div",
              { className: "dsh-agy-head-actions" },
              outputViewer.data?.totalChars !== undefined
                ? h("span", { className: "dsh-agy-toggle-sub" }, `${outputViewer.data.totalChars} 字符`)
                : null,
              h(
                "button",
                { type: "button", className: "dsh-agy-mini-btn", onClick: () => onOpenOutputFile(detail) },
                "刷新"
              ),
              h(
                "button",
                { type: "button", className: "dsh-agy-mini-btn", onClick: onCloseOutputViewer },
                "关闭"
              )
            )
          ),
          outputViewer.loading
            ? h("div", { className: "dsh-agy-diff-empty" }, "正在读取完整输出文件…")
            : outputViewer.error
            ? h("div", { className: "dsh-agy-err" }, outputViewer.error)
            : outputViewer.data && outputViewer.data.ok
            ? h("pre", { className: "dsh-agy-pre" }, outputViewer.data.content || "(输出文件为空)")
            : h("div", { className: "dsh-agy-diff-empty" }, outputViewer.data?.error || "暂无输出文件")
        )
      : null,
    h(
      "section",
      { className: "dsh-agy-panel-card", "data-task-timeline": "true" },
      h(
        "div",
        { className: "dsh-agy-head" },
        h("h3", null, `完整时间线（${steps.length} 步）`),
        isLive ? h("span", { className: "dsh-agy-badge" }, "实时刷新中") : null
      ),
      lifecycle.length > 0
        ? h(
            "div",
            { className: "dsh-agy-lifecycle-strip" },
            lifecycle.map((ev, idx) =>
              h(
                "span",
                { key: `${ev.type}-${idx}`, className: "dsh-agy-lifecycle-chip" },
                `${LIFECYCLE_LABELS[ev.type] || ev.type} ${formatTaskTime(ev.at)}`
              )
            )
          )
        : null,
      renderActivityRows(steps, {
        showAll: true,
        taskId: detail.task_id,
        openFile,
        onToggleStepDiff: stepDiffs.toggleStepDiff,
        expandedSteps: stepDiffs.expandedSteps,
        stepDiffCache: stepDiffs.stepDiffCache,
        stepLoadingMap: stepDiffs.stepLoadingMap,
        stepErrorMap: stepDiffs.stepErrorMap,
        diffWrap: stepDiffs.diffWrap,
        onToggleDiffWrap: stepDiffs.toggleDiffWrap,
        emptyText: isQueued
          ? "任务正在排队中，启动后将在此实时显示执行步骤。"
          : isRunning
          ? "任务执行中，正在等待步骤流…"
          : "该任务暂无步骤记录。",
      }),
      renderFileChangesBar(fileChanges, { selectedKey: selectedFileKey, onSelectFile: (fc) => onToggleFileDiff(detail, fc) }),
      selectedFileKey
        ? h(FileDiffViewer, {
            diffEntry: selectedDiffEntry,
            fallbackMeta: selectedFallbackMeta,
            loading: fileDiffLoading && !selectedDiffEntry,
            error: fileDiffError,
            openFile,
            wrap: stepDiffs.diffWrap,
            onToggleWrap: stepDiffs.toggleDiffWrap,
            onClose: onCloseFileDiff,
          })
        : null
    ),
    !outputViewer.open && Array.isArray(detail.question_history) && detail.question_history.length > 0 && !detail.mask_persistence
      ? h(
          "section",
          { className: "dsh-agy-panel-card", "data-task-question-history": "true" },
          h("h3", null, `用户问答记录 (${detail.question_history.length})`),
          detail.question_history.map((qh, idx) =>
            h(
              "div",
              { key: `qh-${idx}`, className: "dsh-agy-toggle-sub" },
              `${qh.outcome === "answered" ? "已回答" : qh.outcome === "skipped" ? "已跳过" : qh.outcome === "canceled" ? "已取消" : "未回答"} · ${qh.count || 1} 题` +
                (Array.isArray(qh.items) && qh.items.length > 0
                  ? `（${qh.items.map((it) => `${it.question}: ${it.answer}`).join("；")}）`
                  : "")
            )
          )
        )
      : null,
    !outputViewer.open && detail.response
      ? h(
          "section",
          { className: "dsh-agy-panel-card" },
          h("h3", null, "响应输出预览"),
          h("pre", { className: "dsh-agy-pre" }, detail.response)
        )
      : null
  );
}
