function normalizeSingleHunk(hk) {
  if (!hk || typeof hk !== "object") return null;
  const rawLines = Array.isArray(hk.lines) ? hk.lines : [];
  let oldCursor = Number.isFinite(Number(hk.oldStart)) ? Number(hk.oldStart) : 1;
  let newCursor = Number.isFinite(Number(hk.newStart)) ? Number(hk.newStart) : 1;
  const rows = [];
  let oldCountCalc = 0;
  let newCountCalc = 0;

  for (const ln of rawLines) {
    if (typeof ln === "string") {
      const prefix = ln[0];
      const text = ln.slice(1);
      if (prefix === "+") {
        rows.push({ kind: "add", dataLine: "add", oldLine: null, newLine: newCursor++, sign: "+", text });
        newCountCalc += 1;
      } else if (prefix === "-") {
        rows.push({ kind: "del", dataLine: "del", oldLine: oldCursor++, newLine: null, sign: "-", text });
        oldCountCalc += 1;
      } else {
        rows.push({ kind: "context", dataLine: "ctx", oldLine: oldCursor++, newLine: newCursor++, sign: " ", text });
        oldCountCalc += 1;
        newCountCalc += 1;
      }
      continue;
    }
    if (!ln || typeof ln !== "object") continue;
    if (ln.type === "add") {
      const newLine = ln.newLine !== null && ln.newLine !== undefined ? ln.newLine : newCursor++;
      rows.push({ kind: "add", dataLine: "add", oldLine: null, newLine, sign: "+", text: ln.text || "" });
      newCountCalc += 1;
    } else if (ln.type === "del") {
      const oldLine = ln.oldLine !== null && ln.oldLine !== undefined ? ln.oldLine : oldCursor++;
      rows.push({ kind: "del", dataLine: "del", oldLine, newLine: null, sign: "-", text: ln.text || "" });
      oldCountCalc += 1;
    } else {
      const oldLine = ln.oldLine !== null && ln.oldLine !== undefined ? ln.oldLine : oldCursor++;
      const newLine = ln.newLine !== null && ln.newLine !== undefined ? ln.newLine : newCursor++;
      rows.push({ kind: "context", dataLine: "ctx", oldLine, newLine, sign: " ", text: ln.text || "" });
      oldCountCalc += 1;
      newCountCalc += 1;
    }
  }

  const oldStart = Number.isFinite(Number(hk.oldStart)) ? Number(hk.oldStart) : (oldCountCalc > 0 ? 1 : 0);
  const newStart = Number.isFinite(Number(hk.newStart)) ? Number(hk.newStart) : (newCountCalc > 0 ? 1 : 0);
  const oldLines = Number.isFinite(Number(hk.oldLines))
    ? Number(hk.oldLines)
    : (Number.isFinite(Number(hk.oldCount)) ? Number(hk.oldCount) : oldCountCalc);
  const newLines = Number.isFinite(Number(hk.newLines))
    ? Number(hk.newLines)
    : (Number.isFinite(Number(hk.newCount)) ? Number(hk.newCount) : newCountCalc);

  return {
    oldStart,
    oldLines,
    newStart,
    newLines,
    header: hk.header || `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`,
    rows,
  };
}

function normalizeDshDiffHunks(rawHunks) {
  if (!Array.isArray(rawHunks)) return [];
  const out = [];
  for (const hk of rawHunks) {
    const norm = normalizeSingleHunk(hk);
    if (norm) out.push(norm);
  }
  return out;
}

function buildDshDiffCardModel(diffEntry, fallbackMeta, step) {
  const meta = diffEntry || fallbackMeta || (step
    ? {
        kind: step.activity_kind || (step.diff?.isNew ? "create" : step.diff?.isDeleted ? "delete" : "edit"),
        isNew: Boolean(step.diff?.isNew),
        isDeleted: Boolean(step.diff?.isDeleted),
        rel_path: step.target_label || "",
        path: step.target_path || "",
      }
    : {});
  const kind = diffKindClass(meta);
  const isNew = Boolean(meta.isNew || kind === "create");
  const isDeleted = Boolean(meta.isDeleted || kind === "delete");
  const hunks = normalizeDshDiffHunks(diffEntry?.hunks);
  const filePath = meta.path || meta.rel_path || meta.name || step?.target_path || step?.target_label || "";
  const fileLabel = meta.rel_path || meta.name || meta.path || step?.target_label || "变更文件";
  const note = isNew
    ? "新增文件"
    : isDeleted
    ? "已删除文件"
    : (diffEntry && hunks.length === 0 ? "文件内容无变更" : null);

  return {
    meta,
    kind,
    isNew,
    isDeleted,
    filePath,
    fileLabel,
    hunks,
    note,
    truncated: Boolean(diffEntry?.truncated),
    omittedLines: Number(diffEntry?.omittedLines || 0),
    stats: diffEntry || fallbackMeta || step?.diff || null,
  };
}

function canUseDshCodeHighlighter() {
  return Boolean(
    dshPrimitives &&
    typeof dshPrimitives.useCodeHighlighter === "function" &&
    typeof dshPrimitives.languageForPath === "function"
  );
}

function highlightSideMap(rows, side, highlighter) {
  const source = [];
  for (const row of rows) {
    const no = side === "old" ? row.oldLine : row.newLine;
    if (no !== null && no !== undefined) {
      source.push({ no, text: row.text });
    }
  }
  if (source.length === 0) return new Map();
  const highlighted = highlighter(source.map((line) => line.text).join("\n"));
  if (highlighted === undefined) return undefined;
  const map = new Map();
  source.forEach((line, index) => {
    map.set(line.no, highlighted[index] || []);
  });
  return map;
}

function buildHunkHighlights(hunk, highlighter) {
  return {
    old: highlightSideMap(hunk.rows, "old", highlighter),
    new: highlightSideMap(hunk.rows, "new", highlighter),
  };
}

function renderDshDiffText(text, spans) {
  if (spans === undefined) {
    return h("span", { className: "dsh-agy-filediff-text" }, text);
  }
  return h(
    "span",
    { className: "dsh-agy-filediff-text", "data-diff-code": "" },
    spans.map((span, index) => h("span", { key: index, style: span.style }, span.text))
  );
}

function renderDshHunkSections(hunks, highlights = null) {
  return hunks.map((hk, hIdx) => {
    const hl = highlights ? highlights[hIdx] : null;
    return h(
      "section",
      { key: `h-${hIdx}`, className: "dsh-agy-filediff-hunk" },
      h("div", { className: "dsh-agy-filediff-hunk-header", "data-diff-hunk-header": "" }, hk.header),
      hk.rows.map((row, rIdx) => {
        const oldStr = row.oldLine !== null && row.oldLine !== undefined ? String(row.oldLine) : "";
        const newStr = row.newLine !== null && row.newLine !== undefined ? String(row.newLine) : "";
        const spans = hl
          ? (row.kind === "add"
              ? (hl.new ? hl.new.get(row.newLine) : undefined)
              : (hl.old ? hl.old.get(row.oldLine) : undefined))
          : undefined;
        return h(
          "div",
          {
            key: `l-${hIdx}-${rIdx}`,
            className: `dsh-agy-filediff-line dsh-agy-filediff-${row.kind}`,
            "data-diff-line": row.dataLine,
            "data-dsh-diff-kind": row.kind,
            "data-old-line": oldStr,
            "data-new-line": newStr,
          },
          h("span", { className: "dsh-agy-filediff-number" }, oldStr),
          h("span", { className: "dsh-agy-filediff-number" }, newStr),
          h("span", { className: "dsh-agy-filediff-sign" }, row.sign),
          renderDshDiffText(row.text, spans)
        );
      })
    );
  });
}

function DshHighlightedHunks({ filePath, hunks }) {
  const lang = dshPrimitives.languageForPath(filePath || "");
  const highlighter = dshPrimitives.useCodeHighlighter(lang);
  const highlights = hunks.map((hk) => buildHunkHighlights(hk, highlighter));
  return renderDshHunkSections(hunks, highlights);
}

function DshNativeFileDiffCard({
  scope = "file",
  step = null,
  diffEntry = null,
  fallbackMeta = null,
  noDiff = false,
  loading = false,
  error = "",
  openFile,
  onClose,
  wrap = false,
  onToggleWrap,
}) {
  const model = buildDshDiffCardModel(diffEntry, fallbackMeta, step);
  const hasMissingStepDiff = scope === "step" && (noDiff || !diffEntry || (!model.isNew && !model.isDeleted && model.hunks.length === 0));
  const rootProps = {
    className: "dsh-agy-filediff-root",
    "data-diff-viewer": "true",
    "data-diff-renderer": "dsh-filediff",
    "data-diff-scope": scope,
    "data-diff-kind": model.kind,
    "data-diff-file": model.fileLabel,
  };
  if (scope === "step") {
    rootProps["data-step-diff-panel"] = String(step?.step_index ?? "");
  }

  const bodyProps = {
    className: "dsh-agy-filediff-body",
    "data-review-view": "unified",
  };
  if (wrap) bodyProps["data-review-wrap"] = "";

  let bodyChildren;
  if (loading) {
    bodyChildren = h(
      "p",
      { className: "dsh-agy-filediff-status", role: "status" },
      scope === "step" ? "正在加载步骤差异…" : "正在加载文件差异…"
    );
  } else if (error) {
    bodyChildren = h("div", { className: "dsh-agy-err" }, error);
  } else if (hasMissingStepDiff) {
    bodyChildren = h(
      "p",
      { className: "dsh-agy-filediff-status", "data-step-diff-empty": "true" },
      "该步骤无 diff 记录"
    );
  } else if (model.hunks.length === 0) {
    bodyChildren = h(
      "p",
      { className: "dsh-agy-filediff-note", "data-diff-note": "empty" },
      model.isNew ? "新增文件（0 行）" : model.isDeleted ? "已删除文件（0 行）" : "文件内容无变更"
    );
  } else {
    bodyChildren = [
      model.note
        ? h("p", { key: "note", className: "dsh-agy-filediff-note", "data-diff-note": "metadata" }, model.note)
        : null,
      model.truncated
        ? h("p", { key: "trunc", className: "dsh-agy-filediff-note", "data-diff-truncated": "" }, `已截断，省略其余 ${model.omittedLines} 行`)
        : null,
      canUseDshCodeHighlighter()
        ? h(DshHighlightedHunks, { key: "hunks", filePath: model.filePath, hunks: model.hunks })
        : renderDshHunkSections(model.hunks, null),
    ];
  }

  return h(
    "div",
    rootProps,
    h(
      "div",
      { className: "dsh-agy-filediff-header" },
      h(
        "div",
        { className: "dsh-agy-card-left" },
        h("span", { className: `dsh-agy-diff-kind-badge ${model.kind}` }, diffKindLabel(model.meta)),
        scope === "step"
          ? h("span", { className: "dsh-agy-toggle-sub" }, `步骤 #${step?.step_index ?? "-"}`)
          : null,
        h("span", { className: "dsh-agy-act-target", title: model.filePath || model.fileLabel }, model.fileLabel),
        renderDiffNumbers(model.stats)
      ),
      h(
        "div",
        { className: "dsh-agy-head-actions" },
        typeof onToggleWrap === "function"
          ? h(
              "button",
              {
                type: "button",
                className: "dsh-agy-mini-btn" + (wrap ? " active" : ""),
                "data-diff-wrap-toggle": "true",
                "aria-pressed": String(Boolean(wrap)),
                onClick: (ev) => {
                  ev.stopPropagation();
                  onToggleWrap();
                },
              },
              "折行"
            )
          : null,
        typeof openFile === "function" && model.filePath && !model.isDeleted && model.kind !== "delete"
          ? h(
              "button",
              {
                type: "button",
                className: "dsh-agy-mini-btn",
                onClick: (ev) => {
                  ev.stopPropagation();
                  openFile(model.filePath);
                },
              },
              "打开文件"
            )
          : null,
        scope === "file" && typeof onClose === "function"
          ? h(
              "button",
              {
                type: "button",
                className: "dsh-agy-mini-btn",
                onClick: (ev) => {
                  ev.stopPropagation();
                  onClose();
                },
              },
              "收起"
            )
          : null
      )
    ),
    h("div", bodyProps, bodyChildren)
  );
}

function FileDiffViewer({ diffEntry, fallbackMeta, loading, error, openFile, onClose, wrap = false, onToggleWrap }) {
  return h(DshNativeFileDiffCard, {
    scope: "file",
    diffEntry,
    fallbackMeta,
    loading,
    error,
    openFile,
    onClose,
    wrap,
    onToggleWrap,
  });
}

function StepDiffInline({ step, diffEntry, noDiff, loading, error, openFile, wrap = false, onToggleWrap }) {
  return h(
    "div",
    { className: "dsh-agy-step-diff-wrap" },
    h(DshNativeFileDiffCard, {
      scope: "step",
      step,
      diffEntry,
      noDiff,
      loading,
      error,
      openFile,
      wrap,
      onToggleWrap,
    })
  );
}
