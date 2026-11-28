/**
 * Host `ctx.jobs` integration bridge for event-driven Antigravity task & delegate
 * completion notifications, explicit-wait synchronization, fallback degradation,
 * and duplicate-notification suppression.
 */
import {
  buildDelegateCompletionNotice,
  buildJobLabel,
  buildTaskCompletionNotice,
  formatDurationSeconds,
  formatTaskProgress,
  HOST_DEFAULT_NOTICE_BYTES,
  resolveElapsedSeconds,
} from './job-notice.js'

export function resolveJobOwnerId(exec) {
  const raw = exec?.agent?.id ?? exec?.agent?.session?.id
  if (raw === undefined || raw === null) return ''
  return String(raw).trim()
}

function makeAbortError(message = 'Operation aborted') {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function raceWithTimeout(promise, ms, fallbackValue = null) {
  let timer = null
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallbackValue), ms)
    if (typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  })
}

export function mapJobErrorToFallback(err) {
  const code = err?.code || ''
  if (code === 'JOB_CONTROLLER_UNAVAILABLE') {
    return {
      reason: 'job_controller_unavailable',
      message: '宿主未挂载后台任务控制器（@deepseek-ai/dsh-tool-jobs），已自动降级为阻塞/轮询模式。',
    }
  }
  if (code === 'JOB_OWNER_NOT_LIVE') {
    return {
      reason: 'owner_not_live',
      message: '当前会话无在线 Agent 实例，无法投递事件通知，已自动降级为阻塞/轮询模式。',
    }
  }
  if (code === 'JOB_OWNER_REGISTRY_UNAVAILABLE') {
    return {
      reason: 'owner_registry_unavailable',
      message: '宿主未挂载 Agent 注册表，无法投递事件通知，已自动降级为阻塞/轮询模式。',
    }
  }
  if (code === 'JOB_LIMIT_REACHED') {
    return {
      reason: 'job_limit_reached',
      message: '当前会话的宿主后台任务数已达上限，已自动降级为阻塞/轮询模式。',
    }
  }
  return {
    reason: 'job_registration_failed',
    message: `宿主后台任务注册失败（${err?.message || String(err)}），已自动降级为阻塞/轮询模式。`,
  }
}

export class AntigravityJobBridge {
  constructor() {
    this.byTaskId = new Map()
    this.byRunId = new Map()
  }

  resolveDispatchMode({
    ctx,
    exec,
    sessionCfg = {},
    explicitWait,
    explicitWaitSeconds,
    explicitNotify,
    fallbackWaitDefault = 180,
  } = {}) {
    const wantsNotify = explicitNotify !== undefined
      ? Boolean(explicitNotify)
      : sessionCfg.eventNotifications !== false

    const hasExplicitWaitSec = explicitWaitSeconds !== undefined
      && explicitWaitSeconds !== null
      && Number.isFinite(Number(explicitWaitSeconds))
    const explicitSec = hasExplicitWaitSec
      ? Math.max(0, Math.min(300, Number(explicitWaitSeconds)))
      : null
    const wantsExplicitWait = explicitWait === true || (explicitSec !== null && explicitSec > 0)
    const explicitZeroWait = explicitWait === false || (explicitSec !== null && explicitSec <= 0)
    const waitSeconds = wantsExplicitWait
      ? (explicitSec !== null && explicitSec > 0 ? explicitSec : fallbackWaitDefault)
      : (explicitZeroWait ? 0 : fallbackWaitDefault)

    if (!wantsNotify) {
      return {
        mode: 'disabled',
        wantsExplicitWait,
        waitSeconds,
        jobs: null,
        owner: '',
        fallbackReason: null,
        fallbackMessage: null,
      }
    }

    let jobs = null
    try {
      jobs = ctx?.get?.('jobs') || null
    } catch {
      jobs = null
    }
    if (!jobs || typeof jobs.start !== 'function' || typeof jobs.wait !== 'function') {
      return {
        mode: 'fallback_blocking',
        wantsExplicitWait,
        waitSeconds,
        jobs: null,
        owner: '',
        fallbackReason: 'jobs_service_unavailable',
        fallbackMessage: '宿主未挂载后台任务服务（ctx.jobs），已自动降级为阻塞/轮询模式。',
      }
    }

    const owner = resolveJobOwnerId(exec)
    if (!owner) {
      return {
        mode: 'fallback_blocking',
        wantsExplicitWait,
        waitSeconds,
        jobs: null,
        owner: '',
        fallbackReason: 'owner_session_unavailable',
        fallbackMessage: '当前调用缺少宿主会话所有者（exec.agent），无法投递会话内通知，已自动降级为阻塞/轮询模式。',
      }
    }

    return {
      mode: 'event',
      wantsExplicitWait,
      waitSeconds,
      jobs,
      owner,
      fallbackReason: null,
      fallbackMessage: null,
    }
  }

  async dispatchTask({
    ctx,
    exec,
    runner,
    sessionCfg = {},
    startParams,
    explicitWait,
    explicitWaitSeconds,
    explicitNotify,
    hostLimitBytes = HOST_DEFAULT_NOTICE_BYTES,
  }) {
    const plan = this.resolveDispatchMode({
      ctx,
      exec,
      sessionCfg,
      explicitWait,
      explicitWaitSeconds,
      explicitNotify,
      fallbackWaitDefault: sessionCfg.defaultWaitSeconds ?? 180,
    })

    if (plan.mode !== 'event') {
      const snap = await runner.startTask({
        ...startParams,
        waitSeconds: plan.waitSeconds,
        signal: exec?.signal,
      })
      const rec = runner.tasks.get(snap.task_id)
      if (rec) {
        rec.notification_mode = plan.mode
        if (plan.fallbackReason) {
          rec.fallback_reason = plan.fallbackReason
          rec.fallback_message = plan.fallbackMessage
        }
        runner.saveTasks()
      }
      return {
        ...snap,
        job_id: null,
        notification_mode: plan.mode,
        ...(plan.fallbackReason ? { fallback_reason: plan.fallbackReason, fallback_message: plan.fallbackMessage } : {}),
      }
    }

    if (exec?.signal?.aborted) throw makeAbortError('Task dispatch aborted')

    const initialSnap = await runner.startTask({
      ...startParams,
      waitSeconds: 0,
      signal: undefined,
    })
    const record = runner.tasks.get(initialSnap.task_id)
    if (!record) {
      return { ...initialSnap, job_id: null, notification_mode: 'inline' }
    }

    const label = buildJobLabel({
      taskId: record.task_id,
      promptPreview: record.prompt_preview,
      maskPersistence: Boolean(record.mask_persistence),
    })

    let jobId
    let unsubscribe = () => {}
    try {
      jobId = plan.jobs.start({
        kind: 'antigravity',
        label,
        owner: plan.owner,
        outputLimitBytes: hostLimitBytes,
        ...(exec?.callId ? { toolCall: { callId: exec.callId, rootCallId: exec.rootCallId || exec.callId } } : {}),
        run: (jobHandle) => {
          let settled = false
          let resolveDone
          const done = new Promise((resolve) => { resolveDone = resolve })

          jobHandle.updateProgress(formatTaskProgress(record))

          const settleOnce = (finalRecord) => {
            if (settled) return
            settled = true
            unsubscribe()
            this.byTaskId.delete(record.task_id)
            const snap = runner.snapshot(finalRecord, { includeEphemeral: false })
            const diffAvailable = Boolean(runner.readTaskDiff(finalRecord.task_id)?.files?.length)
            const jobStatus = finalRecord.status === 'canceled'
              ? 'killed'
              : (finalRecord.status === 'failed' || finalRecord.status === 'partial')
                ? 'failed'
                : 'completed'
            const detail = `task=${finalRecord.task_id}, ${formatDurationSeconds(resolveElapsedSeconds(finalRecord))}`
            const resultText = buildTaskCompletionNotice({
              snapshot: snap,
              jobId: jobHandle.id,
              kind: 'antigravity',
              label,
              jobStatus,
              detail,
              diffAvailable,
              hostLimitBytes,
            })
            resolveDone({ status: jobStatus, detail, result: resultText })
          }

          unsubscribe = runner.onTaskEvent(record.task_id, (ev) => {
            if (ev.type === 'settled') {
              settleOnce(ev.record)
            } else if (ev.type === 'started' && ev.wasQueued) {
              jobHandle.updateProgress('已开始执行（从队列出队）')
            } else {
              jobHandle.updateProgress(formatTaskProgress(ev.record))
            }
          })

          if (runner.isTerminalStatus(record.status)) {
            queueMicrotask(() => settleOnce(record))
          }

          return {
            cancel: () => {
              void runner.cancelTask({ taskId: record.task_id })
            },
            done,
          }
        },
      })
    } catch (err) {
      unsubscribe()
      const fb = mapJobErrorToFallback(err)
      record.notification_mode = 'fallback_blocking'
      record.fallback_reason = fb.reason
      record.fallback_message = fb.message
      runner.saveTasks()
      if (plan.waitSeconds > 0 && !runner.isTerminalStatus(record.status)) {
        await runner.waitForTask(record.task_id, plan.waitSeconds, exec?.signal)
      }
      return {
        ...runner.snapshot(record, { includeEphemeral: false }),
        job_id: null,
        notification_mode: 'fallback_blocking',
        fallback_reason: fb.reason,
        fallback_message: fb.message,
      }
    }

    record.job_id = jobId
    record.notification_mode = 'event'
    runner.saveTasks()
    this.byTaskId.set(record.task_id, {
      taskId: record.task_id,
      jobId,
      owner: plan.owner,
      jobs: plan.jobs,
    })

    if (plan.wantsExplicitWait) {
      const waitMs = Math.max(1, Math.round(plan.waitSeconds * 1000))
      const view = await plan.jobs.wait(jobId, waitMs, plan.owner, exec?.signal)
      const isTerminal = view.status !== 'running' && view.status !== 'stopping'
      const snap = runner.snapshot(record, { includeEphemeral: false })
      return {
        ...snap,
        job_id: jobId,
        notification_mode: isTerminal ? 'inline' : 'event',
        ...(!isTerminal ? { wait_timed_out: true } : {}),
      }
    }

    return {
      ...runner.snapshot(record, { includeEphemeral: false }),
      job_id: jobId,
      notification_mode: 'event',
    }
  }

  async dispatchDelegate({
    ctx,
    exec,
    purge,
    runner,
    sessionCfg = {},
    delegateParams,
    explicitWait,
    explicitWaitSeconds,
    explicitNotify,
    hostLimitBytes = HOST_DEFAULT_NOTICE_BYTES,
  }) {
    if (delegateParams.dryRun) {
      return purge.delegate(delegateParams)
    }

    const purgeCfg = purge.getConfig(delegateParams.dshSessionId)
    const plan = this.resolveDispatchMode({
      ctx,
      exec,
      sessionCfg,
      explicitWait,
      explicitWaitSeconds,
      explicitNotify,
      fallbackWaitDefault: purgeCfg.waitSeconds ?? 180,
    })

    if (plan.mode !== 'event') {
      const res = await purge.delegate({
        ...delegateParams,
        waitSeconds: plan.waitSeconds,
        signal: exec?.signal,
      })
      const firstTaskId = res?.results?.[0]?.task_id || res?.scout?.task_id || null
      return {
        ...res,
        job_id: null,
        task_id: firstTaskId,
        notification_mode: plan.mode,
        ...(plan.fallbackReason ? { fallback_reason: plan.fallbackReason, fallback_message: plan.fallbackMessage } : {}),
      }
    }

    if (exec?.signal?.aborted) throw makeAbortError('Delegate dispatch aborted')

    const prepared = await purge.startBackgroundDelegate(delegateParams)
    const label = buildJobLabel({
      runId: prepared.runId,
      maskPersistence: !prepared.enabled,
      unitCount: prepared.unitCount,
      level: prepared.level,
    })

    let jobId
    try {
      jobId = plan.jobs.start({
        kind: 'antigravity',
        label,
        owner: plan.owner,
        outputLimitBytes: hostLimitBytes,
        ...(exec?.callId ? { toolCall: { callId: exec.callId, rootCallId: exec.rootCallId || exec.callId } } : {}),
        run: (jobHandle) => {
          let settled = false
          let resolveDone
          const done = new Promise((resolve) => { resolveDone = resolve })

          jobHandle.updateProgress(
            !prepared.enabled
              ? '直转启动（未脱敏）'
              : (prepared.unitCount === 1
                ? `脱敏直转 (${prepared.level})`
                : `委派启动 (${prepared.unitCount} 切片 · ${prepared.level})`),
          )

          const settleOnce = (runResult, err) => {
            if (settled) return
            settled = true
            this.byRunId.delete(prepared.runId)
            const runRecord = prepared.getRunRecord()
            const status = err ? 'failed' : (runResult?.status || runRecord?.status || 'completed')
            const jobStatus = status === 'canceled'
              ? 'killed'
              : (status === 'failed' || status === 'blocked' || status === 'partial' || err ? 'failed' : 'completed')
            const primaryTaskId = runResult?.results?.[0]?.task_id
              || runResult?.scout?.task_id
              || prepared.firstTaskId
            let diffAvailable = false
            for (const u of runRecord?.units || []) {
              if (u.task_id && runner.readTaskDiff(u.task_id)?.files?.length) {
                diffAvailable = true
                break
              }
            }
            const detail = `run=${prepared.runId}, ${runResult?.stats?.completed ?? 0}/${runResult?.stats?.dispatched ?? prepared.unitCount}`
            const resultText = buildDelegateCompletionNotice({
              runResult,
              runRecord,
              jobId: jobHandle.id,
              taskId: primaryTaskId,
              kind: 'antigravity',
              label,
              jobStatus,
              detail,
              diffAvailable,
              error: err,
              hostLimitBytes,
            })
            resolveDone({ status: jobStatus, detail, result: resultText })
          }

          const execPromise = prepared.startExecution((line) => {
            if (!settled && line) jobHandle.updateProgress(line)
          })
          void execPromise.then(
            (res) => settleOnce(res, null),
            (err) => settleOnce(null, err),
          )

          return {
            cancel: (reason) => {
              void prepared.cancel(reason)
            },
            done,
          }
        },
      })
    } catch (err) {
      const fb = mapJobErrorToFallback(err)
      const execPromise = prepared.startExecution(() => {})
      if (plan.waitSeconds > 0) {
        const timeoutRes = await raceWithTimeout(
          execPromise.then((res) => ({ done: true, res })),
          plan.waitSeconds * 1000,
          { done: false },
        )
        if (timeoutRes.done) {
          const firstTaskId = timeoutRes.res?.results?.[0]?.task_id || timeoutRes.res?.scout?.task_id || prepared.firstTaskId
          return {
            ...timeoutRes.res,
            job_id: null,
            task_id: firstTaskId,
            notification_mode: 'fallback_blocking',
            fallback_reason: fb.reason,
            fallback_message: fb.message,
          }
        }
      } else {
        await raceWithTimeout(prepared.firstTaskReady, 100, null)
      }
      const statusSnap = await purge.status({ runId: prepared.runId, waitSeconds: 0, dshSessionId: delegateParams.dshSessionId })
      return {
        ...statusSnap,
        job_id: null,
        task_id: prepared.firstTaskId,
        notification_mode: 'fallback_blocking',
        fallback_reason: fb.reason,
        fallback_message: fb.message,
      }
    }

    purge.attachRunJobId(prepared.runId, jobId)
    this.byRunId.set(prepared.runId, {
      runId: prepared.runId,
      jobId,
      owner: plan.owner,
      jobs: plan.jobs,
      cancel: prepared.cancel,
    })

    if (plan.wantsExplicitWait) {
      const waitMs = Math.max(1, Math.round(plan.waitSeconds * 1000))
      const view = await plan.jobs.wait(jobId, waitMs, plan.owner, exec?.signal)
      const isTerminal = view.status !== 'running' && view.status !== 'stopping'
      if (isTerminal) {
        const finalRes = await prepared.getFinalResult()
        const firstTaskId = finalRes?.results?.[0]?.task_id || finalRes?.scout?.task_id || prepared.firstTaskId
        return {
          ...finalRes,
          job_id: jobId,
          task_id: firstTaskId,
          notification_mode: 'inline',
        }
      }
      await raceWithTimeout(prepared.firstTaskReady, 80, null)
      return {
        ...prepared.baseResult,
        status: 'running',
        job_id: jobId,
        task_id: prepared.firstTaskId,
        notification_mode: 'event',
        wait_timed_out: true,
      }
    }

    const firstInfo = await raceWithTimeout(prepared.firstTaskReady, 100, null)
    const taskId = firstInfo?.task_id || prepared.firstTaskId
    const initialStatus = firstInfo?.status === 'queued' ? 'queued' : 'running'
    return {
      ...prepared.baseResult,
      status: initialStatus,
      job_id: jobId,
      task_id: taskId,
      notification_mode: 'event',
    }
  }

  async waitForTaskJob({ taskId, waitSeconds, owner, signal } = {}) {
    if (!taskId || !owner || !(Number(waitSeconds) > 0)) return false
    const entry = this.byTaskId.get(taskId)
    if (!entry || entry.owner !== owner) return false
    const ms = Math.min(300, Math.max(0.01, Number(waitSeconds))) * 1000
    await entry.jobs.wait(entry.jobId, ms, owner, signal)
    return true
  }

  async waitForRunJob({ runId, waitSeconds, owner, signal } = {}) {
    if (!runId || !owner || !(Number(waitSeconds) > 0)) return false
    const entry = this.byRunId.get(runId)
    if (!entry || entry.owner !== owner) return false
    const ms = Math.min(300, Math.max(0.01, Number(waitSeconds))) * 1000
    await entry.jobs.wait(entry.jobId, ms, owner, signal)
    return true
  }

  async cancelTaskViaJob({ taskId = '', owner = '', runner, dshSessionId = '' } = {}) {
    let targetId = String(taskId || '').trim()
    if (!targetId && dshSessionId) targetId = runner.configStore.getLastTaskId(dshSessionId) || ''
    const entry = targetId ? this.byTaskId.get(targetId) : null
    if (entry && owner && entry.owner === owner) {
      let outcome = 'already-finished'
      try {
        outcome = entry.jobs.kill(entry.jobId, owner, 'canceled via antigravity_cancel')
      } catch {
        outcome = 'already-finished'
      }
      if (outcome === 'requested') {
        try {
          await entry.jobs.wait(entry.jobId, 10_000, owner)
        } catch { /* ignore wait failures during cancel */ }
      }
      const record = runner.tasks.get(targetId)
      if (record && runner.isTerminalStatus(record.status)) {
        return runner.snapshot(record, { includeSteps: false, maxResponseChars: 2000 })
      }
    }
    return runner.cancelTask({ taskId: targetId, dshSessionId })
  }

  async dispose() {
    const cancelOps = []
    for (const entry of [...this.byRunId.values()]) {
      if (typeof entry?.cancel === 'function') {
        cancelOps.push(Promise.resolve().then(() => entry.cancel('disposed')))
      }
    }
    this.byRunId.clear()
    this.byTaskId.clear()
    if (cancelOps.length > 0) {
      await raceWithTimeout(Promise.allSettled(cancelOps), 2000, null)
    }
  }
}
