function splitRecommendedBadge(label) {
  const raw = String(label || "");
  const prefixRe = /^\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*/i;
  const suffixRe = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i;
  if (prefixRe.test(raw)) {
    return { text: raw.replace(prefixRe, "").trim() || raw, recommended: true };
  }
  if (suffixRe.test(raw)) {
    return { text: raw.replace(suffixRe, "").trim() || raw, recommended: true };
  }
  return { text: raw, recommended: false };
}

function AntigravityQuestionCard({ pendingQuestion, sessionId = "", compact = false, onSubmitted = null }) {
  const pq = pendingQuestion;
  const questions = Array.isArray(pq?.questions) ? pq.questions : [];
  const questionKey = `${pq?.task_id || ""}:${pq?.question_id || ""}`;

  const [index, setIndex] = react.useState(0);
  const [drafts, setDrafts] = react.useState({});
  const [busy, setBusy] = react.useState(false);
  const [error, setError] = react.useState("");

  react.useEffect(() => {
    setIndex(0);
    setDrafts({});
    setError("");
    setBusy(false);
  }, [questionKey]);

  if (!pq) return null;

  if (pq.masked || questions.length === 0) {
    return h(
      "div",
      { className: "dsh-agy-question-card" + (compact ? " compact" : ""), "data-agy-question-card": "masked" },
      h("div", { className: "dsh-agy-q-head" }, h("span", { className: "dsh-agy-q-title" }, "等待你直接回答 Antigravity 提问")),
      h("div", { className: "dsh-agy-toggle-sub" }, "当前为未脱敏直通任务，请在对话主窗口底部的问答卡片中直接作答。")
    );
  }

  const safeIdx = Math.max(0, Math.min(questions.length - 1, index));
  const q = questions[safeIdx];
  const curDraft = drafts[q.id] || { selected: [], custom: "" };
  const options = Array.isArray(q.options) ? q.options : [];
  const hasOptions = options.length > 0;
  const isMulti = Boolean(q.multiSelect);

  const setQuestionDraft = (next) => {
    setError("");
    setDrafts((prev) => Object.assign({}, prev, { [q.id]: next }));
  };

  const toggleOption = (optLabel) => {
    if (busy) return;
    if (isMulti) {
      const exists = curDraft.selected.includes(optLabel);
      const selected = exists
        ? curDraft.selected.filter((x) => x !== optLabel)
        : [...curDraft.selected, optLabel];
      setQuestionDraft({ selected, custom: curDraft.custom || "" });
    } else {
      setQuestionDraft({ selected: [optLabel], custom: "" });
    }
  };

  const setCustomText = (val) => {
    if (busy) return;
    setQuestionDraft({
      selected: isMulti ? curDraft.selected : [],
      custom: val,
    });
  };

  const hasAnswer = (d) => Boolean(d && ((Array.isArray(d.selected) && d.selected.length > 0) || String(d.custom || "").trim()));

  const submitAll = async () => {
    if (busy) return;
    const answers = questions.map((item) => {
      const d = drafts[item.id] || { selected: [], custom: "" };
      const custom = String(d.custom || "").trim();
      const selected = Array.isArray(d.selected) ? d.selected : [];
      return {
        id: item.id,
        selected: custom && !item.multiSelect ? [] : selected,
        ...(custom ? { custom } : {}),
      };
    });
    const anyAnswered = answers.some((a) => a.selected.length > 0 || Boolean(a.custom));
    if (!anyAnswered) {
      setError("请选择一个选项或输入回答，也可点击跳过。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await agyApi("answerQuestion", {
        taskId: pq.task_id,
        questionId: pq.question_id,
        sessionId: sessionId || pq.session_id || "",
        answers,
      });
      if (sessionId) void agyStateBus.load(sessionId, true, { lightweight: true }).catch(() => {});
      onSubmitted?.();
    } catch (err) {
      setError(err && err.message ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const skipAll = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await agyApi("skipQuestion", {
        taskId: pq.task_id,
        questionId: pq.question_id,
        sessionId: sessionId || pq.session_id || "",
      });
      if (sessionId) void agyStateBus.load(sessionId, true, { lightweight: true }).catch(() => {});
      onSubmitted?.();
    } catch (err) {
      setError(err && err.message ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const isLast = safeIdx >= questions.length - 1;

  return h(
    "section",
    {
      className: "dsh-agy-question-card" + (compact ? " compact" : ""),
      "data-agy-question-card": pq.question_id,
      "data-task-id": pq.task_id,
    },
    h(
      "div",
      { className: "dsh-agy-q-head" },
      h(
        "div",
        { className: "dsh-agy-q-title-wrap" },
        h("span", { className: "dsh-agy-status-pill waiting" }, "等待回答"),
        h("span", { className: "dsh-agy-q-title" }, q.header || "Antigravity 提问")
      ),
      questions.length > 1
        ? h("span", { className: "dsh-agy-toggle-sub" }, `第 ${safeIdx + 1} / ${questions.length} 题`)
        : null
    ),
    h("div", { className: "dsh-agy-q-prompt" }, q.question),
    q.detail ? h("div", { className: "dsh-agy-toggle-sub" }, q.detail) : null,
    hasOptions
      ? h(
          "div",
          { className: "dsh-agy-q-options", role: isMulti ? "group" : "radiogroup" },
          options.map((opt, optIdx) => {
            const selected = curDraft.selected.includes(opt.label);
            const badge = splitRecommendedBadge(opt.label);
            return h(
              "button",
              {
                key: `${opt.label}-${optIdx}`,
                type: "button",
                role: isMulti ? "checkbox" : "radio",
                "aria-checked": String(selected),
                className: "dsh-agy-q-opt" + (selected ? " selected" : ""),
                disabled: busy,
                onClick: () => toggleOption(opt.label),
              },
              h("span", { className: "dsh-agy-q-opt-mark" }, isMulti ? (selected ? "☑" : "☐") : `${optIdx + 1}`),
              h(
                "span",
                { className: "dsh-agy-q-opt-copy" },
                h(
                  "span",
                  { className: "dsh-agy-q-opt-label" },
                  badge.text,
                  badge.recommended ? h("span", { className: "dsh-agy-badge" }, "推荐") : null
                ),
                opt.description ? h("span", { className: "dsh-agy-toggle-sub" }, opt.description) : null
              )
            );
          })
        )
      : null,
    q.allowCustom || !hasOptions
      ? h("textarea", {
          className: "dsh-agy-q-input",
          rows: compact ? 2 : 3,
          disabled: busy,
          placeholder: hasOptions ? "其他补充回答（选填）…" : "请输入你的回答…",
          value: curDraft.custom || "",
          onChange: (ev) => setCustomText(ev.target.value),
        })
      : null,
    error ? h("div", { className: "dsh-agy-err" }, error) : null,
    h(
      "div",
      { className: "dsh-agy-q-foot" },
      questions.length > 1
        ? h(
            "div",
            { className: "dsh-agy-head-actions" },
            h(
              "button",
              {
                type: "button",
                className: "dsh-agy-mini-btn",
                disabled: busy || safeIdx === 0,
                onClick: () => setIndex((i) => Math.max(0, i - 1)),
              },
              "上一题"
            ),
            h(
              "button",
              {
                type: "button",
                className: "dsh-agy-mini-btn",
                disabled: busy || isLast,
                onClick: () => setIndex((i) => Math.min(questions.length - 1, i + 1)),
              },
              "下一题"
            )
          )
        : h("span", { className: "dsh-agy-toggle-sub" }, "回答将原样回传给 Antigravity"),
      h(
        "div",
        { className: "dsh-agy-head-actions" },
        h(
          "button",
          {
            type: "button",
            className: "dsh-agy-mini-btn",
            "data-agy-question-skip": pq.question_id,
            disabled: busy,
            onClick: skipAll,
          },
          "跳过"
        ),
        !isLast
          ? h(
              "button",
              {
                type: "button",
                className: "dsh-agy-primary-btn",
                disabled: busy || !hasAnswer(curDraft),
                onClick: () => setIndex((i) => Math.min(questions.length - 1, i + 1)),
              },
              "下一题"
            )
          : h(
              "button",
              {
                type: "button",
                className: "dsh-agy-primary-btn",
                "data-agy-question-submit": pq.question_id,
                disabled: busy || !questions.some((item) => hasAnswer(drafts[item.id])),
                onClick: submitAll,
              },
              busy ? "提交中…" : "提交回答"
            )
      )
    )
  );
}
