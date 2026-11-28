/**
 * Bridge current-turn image/file attachments from DSH session log into local files
 * accessible by Antigravity CLI (`--add-dir` + `view_file`).
 */
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { basename, extname, join } from 'node:path'

const MEDIA_EXT_MAP = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
}

function sanitizeFilename(rawName, mediaType, index) {
  const cleanBase = basename(String(rawName || '')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim()
  const extFromMedia = MEDIA_EXT_MAP[String(mediaType || '').toLowerCase()] || ''
  if (!cleanBase) {
    return `attachment-${index + 1}${extFromMedia || '.bin'}`
  }
  if (!extname(cleanBase) && extFromMedia) {
    return `${cleanBase}${extFromMedia}`
  }
  return cleanBase
}

function resolveAttachmentSourcePath(attachmentsSvc, ref, partType) {
  if (!ref || typeof ref !== 'object') return null
  if (typeof ref.path === 'string' && ref.path && existsSync(ref.path)) {
    return ref.path
  }
  if (!attachmentsSvc) return null
  try {
    if (partType === 'image' && typeof attachmentsSvc.imageHostPath === 'function') {
      const p = attachmentsSvc.imageHostPath(ref)
      if (p && existsSync(p)) return p
    }
    if (typeof attachmentsSvc.fileHostPath === 'function') {
      const p = attachmentsSvc.fileHostPath(ref)
      if (p && existsSync(p)) return p
    }
  } catch { /* ignore invalid ref */ }
  return null
}

function findLatestUserMessageContent(session) {
  if (!session || typeof session.ownEvents !== 'function') return []
  let events
  try {
    events = session.ownEvents()
  } catch {
    return []
  }
  if (!Array.isArray(events)) return []

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (!ev || ev.type !== 'user/message') continue
    if (typeof ev.data?.id === 'string' && ev.data.id.startsWith('rewind-')) continue
    const content = Array.isArray(ev.data?.message?.content)
      ? ev.data.message.content
      : Array.isArray(ev.data?.content)
      ? ev.data.content
      : null
    if (content) return content
  }
  return []
}

/**
 * Materialize attachments from the latest user turn in `exec.agent.session`
 * into `<stateDir>/attachments/<rootSessionId>/` so `agy` can inspect them.
 */
export function collectTurnAttachments({ ctx, exec, stateDir, rootSessionId = '' } = {}) {
  const empty = { files: [], attachmentsDir: null, promptBlock: '' }
  const session = exec?.agent?.session
  if (!session || !stateDir) return empty

  const content = findLatestUserMessageContent(session)
  if (content.length === 0) return empty

  let attachmentsSvc = null
  try {
    attachmentsSvc = ctx?.get?.('attachments') || null
  } catch { /* optional */ }

  const safeSession = String(rootSessionId || session.id || 'default').replace(/[^a-zA-Z0-9_-]/g, '_')
  const destDir = join(stateDir, 'attachments', safeSession)
  const files = []

  for (let idx = 0; idx < content.length; idx += 1) {
    const part = content[idx]
    if (!part || (part.type !== 'image' && part.type !== 'file') || !part.attachment) continue
    const ref = part.attachment
    const srcPath = resolveAttachmentSourcePath(attachmentsSvc, ref, part.type)
    if (!srcPath) continue

    const mediaType = String(ref.mediaType || part.mediaType || '')
    const fileName = sanitizeFilename(ref.name || part.name, mediaType, files.length)
    const destPath = join(destDir, `${idx + 1}-${fileName}`)

    mkdirSync(destDir, { recursive: true })
    const srcSize = statSync(srcPath).size
    const alreadyCopied = existsSync(destPath) && statSync(destPath).size === srcSize
    if (!alreadyCopied) {
      copyFileSync(srcPath, destPath)
    }

    files.push({
      name: fileName,
      type: part.type,
      mediaType,
      path: destPath,
    })
  }

  if (files.length === 0) return empty

  const lines = [
    '',
    '[用户本轮附带的文件/图片（已同步至本机路径，请用 view_file 直接查看）：]',
    ...files.map((f) => `- ${f.name} (${f.type}${f.mediaType ? `, ${f.mediaType}` : ''}): ${f.path}`),
  ]
  return {
    files,
    attachmentsDir: destDir,
    promptBlock: lines.join('\n'),
  }
}
