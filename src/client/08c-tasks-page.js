function AntigravityTasksPage({ openFile, openLocalPath }) {
  ensureStylesInjected();
  const [tasks, setTasks] = react.useState([]);
  const [loading, setLoading] = react.useState(true);
  const [error, setError] = react.useState("");
  const [statusFilter, setStatusFilter] = react.useState("all");
  const [timeFilter, setTimeFilter] = react.useState("all");
  const [searchQuery, setSearchQuery] = react.useState("");
  const [selectedTaskId, setSelectedTaskId] = react.useState(() => agyStateBus.consumePendingTaskId() || "");
  const [detailTask, setDetailTask] = react.useState(null);
  const [detailError, setDetailError] = react.useState("");
  const [cancelingId, setCancelingId] = react.useState("");
  const [outputViewer, setOutputViewer] = react.useState({ open: false, loading: false, data: null, error: "" });
  const [copiedMsg, setCopiedMsg] = react.useState("");
  const [openExternalMsg, setOpenExternalMsg] = react.useState("");
  const [selectedFileKey, setSelectedFileKey] = react.useState("");
  const [fileDiffCache, setFileDiffCache] = react.useState({});
  const [fileDiffLoading, setFileDiffLoading] = react.useState(false);
  const [fileDiffError, setFileDiffError] = react.useState("");

  react.useEffect(() => {
    return agyStateBus.subscribePendingTask((tid) => {
      if (tid) {
        agyStateBus.consumePendingTaskId();
        setSelectedTaskId(tid);
      }
    });
  }, []);

  const loadTasks = react.useCallback(async () => {
    try {
      const res = await agyApi("listTasks", { limit: 100 });
      setTasks(Array.isArray(res?.tasks) ? res.tasks : []);
      setError("");
    } catch (err) {
      setError(err && err.message ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const loadDetail = react.useCallback(async (taskId) => {
    if (!taskId) return;
    try {
      const res = await agyApi("getTask", { taskId, maxSteps: 200 });
      if (res && res.task) {
        setDetailTask(res.task);
        setDetailError("");
      } else {
        setDetailError("未找到该任务记录");
      }
    } catch (err) {
      setDetailError(err && err.message ? err.message : String(err));
    }
  }, []);

  const hasLiveTasks = tasks.some((t) => t && (t.status === "running" || t.status === "queued"));

  react.useEffect(() => {
    void loadTasks();
    const iv = safeInterval(() => {
      void loadTasks();
    }, hasLiveTasks ? 1500 : 4000);
    return () => clearInterval(iv);
  }, [hasLiveTasks, loadTasks]);

  const listFallback = selectedTaskId ? (tasks.find((t) => t && t.task_id === selectedTaskId) || null) : null;
  const activeDetail = detailTask && detailTask.task_id === selectedTaskId ? detailTask : listFallback;
  const isDetailLive = Boolean(activeDetail && (activeDetail.status === "running" || activeDetail.status === "queued"));
  const stepDiffs = useTaskStepDiffs(selectedTaskId, isDetailLive);

  react.useEffect(() => {
    if (!selectedTaskId) {
      setDetailTask(null);
      setDetailError("");
      return undefined;
    }
    setOutputViewer({ open: false, loading: false, data: null, error: "" });
    setSelectedFileKey("");
    setFileDiffError("");
    setOpenExternalMsg("");
    void loadDetail(selectedTaskId);
    return undefined;
  }, [selectedTaskId, loadDetail]);

  react.useEffect(() => {
    if (!selectedTaskId || !isDetailLive) return undefined;
    const iv = safeInterval(() => {
      void loadDetail(selectedTaskId);
    }, 1000);
    return () => clearInterval(iv);
  }, [selectedTaskId, isDetailLive, loadDetail]);

  const cancelTask = async (taskId) => {
    if (!taskId) return;
    setCancelingId(taskId);
    try {
      await agyApi("cancelTask", { taskId });
      await Promise.all([
        loadTasks(),
        selectedTaskId === taskId ? loadDetail(taskId) : Promise.resolve(),
      ]);
    } catch (err) {
      if (selectedTaskId === taskId) setDetailError(err && err.message ? err.message : String(err));
      else setError(err && err.message ? err.message : String(err));
    } finally {
      setCancelingId("");
    }
  };

  const openOutputFileViewer = async (task) => {
    if (!task?.task_id) return;
    if (typeof openFile === "function" && task.full_output_path) {
      try { openFile(task.full_output_path); } catch { /* ignore */ }
    }
    setOutputViewer({ open: true, loading: true, data: null, error: "" });
    try {
      const res = await agyApi("readOutput", { taskId: task.task_id, maxChars: 120000 });
      setOutputViewer({ open: true, loading: false, data: res, error: "" });
    } catch (err) {
      setOutputViewer({ open: true, loading: false, data: null, error: err && err.message ? err.message : String(err) });
    }
  };

  const openOutputExternally = async (task) => {
    if (!task?.task_id) return;
    if (typeof openLocalPath === "function" && task.full_output_path) {
      try {
        const res = await openLocalPath(task.full_output_path);
        if (res && res.ok) {
          setOpenExternalMsg("已请求本机应用打开");
          setTimeout(() => setOpenExternalMsg(""), 2200);
          return;
        }
      } catch { /* fallback below */ }
    }
    try {
      await agyApi("openOutputFile", { taskId: task.task_id });
      setOpenExternalMsg("已打开输出文件");
      setTimeout(() => setOpenExternalMsg(""), 2200);
    } catch (err) {
      setOpenExternalMsg(err && err.message ? err.message : "打开失败");
      setTimeout(() => setOpenExternalMsg(""), 2500);
    }
  };

  const toggleFileDiff = async (task, fc) => {
    const key = fileChangeKey(fc);
    if (!key || !task?.task_id) return;
    if (selectedFileKey === key) {
      setSelectedFileKey("");
      setFileDiffError("");
      return;
    }
    setSelectedFileKey(key);
    setFileDiffError("");
    const cacheKey = `${task.task_id}::${key}`;
    if (task.status !== "running" && fileDiffCache[cacheKey]) return;
    setFileDiffLoading(true);
    try {
      const res = await agyApi("readDiff", { taskId: task.task_id, filePath: fc.path || fc.rel_path || fc.name });
      if (res && res.file) {
        setFileDiffCache((prev) => ({ ...prev, [cacheKey]: res.file }));
      }
    } catch (err) {
      setFileDiffError(err && err.message ? err.message : String(err));
    } finally {
      setFileDiffLoading(false);
    }
  };

  const copyText = (text, label) => {
    if (!text) return;
    try {
      navigator.clipboard?.writeText(text);
      setCopiedMsg(`已复制 ${label}`);
      setTimeout(() => setCopiedMsg(""), 2000);
    } catch { /* ignore */ }
  };

  const nowMs = Date.now();
  const visibleTasks = tasks.filter(
    (t) => matchesTaskStatus(t, statusFilter) && matchesTaskTime(t, timeFilter, nowMs) && matchesTaskSearch(t, searchQuery)
  );

  return h(
    "div",
    { className: "dsh-agy-tasks-page" },
    selectedTaskId && activeDetail
      ? renderTaskDetailView({
          detail: activeDetail,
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
          onBack: () => setSelectedTaskId(""),
          onRefreshDetail: () => loadDetail(selectedTaskId),
          onCancelTask: cancelTask,
          onOpenOutputFile: openOutputFileViewer,
          onOpenOutputExternal: openOutputExternally,
          onCloseOutputViewer: () => setOutputViewer({ open: false, loading: false, data: null, error: "" }),
          onCopyText: copyText,
          onToggleFileDiff: toggleFileDiff,
          onCloseFileDiff: () => {
            setSelectedFileKey("");
            setFileDiffError("");
          },
        })
      : selectedTaskId && !activeDetail
      ? h(
          "div",
          { className: "dsh-agy-tasks-wrap", "data-tasks-page": "detail" },
          h(
            "div",
            { className: "dsh-agy-detail-header" },
            h(
              "button",
              {
                type: "button",
                className: "dsh-agy-mini-btn",
                "data-task-detail-back": "true",
                onClick: () => setSelectedTaskId(""),
              },
              "← 返回列表"
            ),
            h("span", { className: "dsh-agy-task-id-mono" }, selectedTaskId)
          ),
          detailError
            ? h("div", { className: "dsh-agy-err" }, detailError)
            : h("div", { className: "dsh-agy-panel-card" }, h("span", { className: "dsh-agy-toggle-sub" }, "正在加载任务详情…"))
        )
      : renderTasksListView({
          tasks,
          visibleTasks,
          loading,
          error,
          statusFilter,
          setStatusFilter,
          timeFilter,
          setTimeFilter,
          searchQuery,
          setSearchQuery,
          cancelingId,
          onSelectTask: (id) => setSelectedTaskId(id),
          onCancelTask: cancelTask,
          onRefresh: loadTasks,
        })
  );
}
