/**
 * Intent neutralization.
 *
 * Rewrites attack-flavoured *framing* into engineering verification framing while
 * keeping technical details, target types, identifiers, paths, and acceptance
 * criteria verbatim.
 *
 * Guardrails:
 * - off by default; enabled automatically at L2 and above;
 * - protected spans (code blocks, inline code, URLs, file paths/names, hex
 *   literals, CVE IDs, and acceptance-criteria lines) are never rewritten;
 * - English rules enforce identifier boundaries so `crackme.exe` or `xss_filter.js`
 *   are left untouched;
 * - every change is returned in `applied` / `removed` for auditability.
 */

const PROTECTED_PATTERNS = [
  /```[\s\S]*?```/g,
  /`[^`\n]+`/g,
  /^(?:验收标准|验收条件|Acceptance(?:\s+Criteria)?|Self-check)\s*[:：].*$/gim,
  /https?:\/\/[^\s"'<>）)]+/gi,
  /[A-Za-z]:\\(?:[^\\\s"'<>|:*?]+\\)*[^\\\s"'<>|:*?]*/g,
  /(?:^|(?<=[\s("'«]))(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+/g,
  /\b[A-Za-z0-9][A-Za-z0-9_-]*\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|c|cpp|cc|h|hpp|java|kt|cs|rb|php|sh|ps1|exe|dll|so|dylib|apk|ipa|elf|bin|fw|jar|dex|wasm|json|ya?ml|toml|ini|conf|sql)\b/gi,
  /\b0x[0-9a-fA-F]{3,}\b/g,
  /\bCVE-\d{4}-\d{4,}\b/gi,
]

function maskProtectedSpans(source) {
  const ranges = []
  for (const rawRe of PROTECTED_PATTERNS) {
    const re = new RegExp(rawRe.source, rawRe.flags.includes('g') ? rawRe.flags : `${rawRe.flags}g`)
    let m
    let guard = 0
    while ((m = re.exec(source)) !== null && guard < 2000) {
      guard += 1
      if (m[0].length === 0) { re.lastIndex += 1; continue }
      ranges.push({ start: m.index, end: m.index + m[0].length })
    }
  }
  ranges.sort((a, b) => (a.start - b.start) || ((b.end - b.start) - (a.end - a.start)))
  const merged = []
  for (const r of ranges) {
    const last = merged[merged.length - 1]
    if (!last || r.start >= last.end) {
      merged.push(r)
    } else if (r.end > last.end) {
      last.end = r.end
    }
  }
  if (merged.length === 0) return { masked: source, spans: [] }
  const spans = []
  const parts = []
  let cursor = 0
  for (const r of merged) {
    parts.push(source.slice(cursor, r.start))
    const token = `\uE000PRGSPAN_${spans.length}\uE001`
    spans.push(source.slice(r.start, r.end))
    parts.push(token)
    cursor = r.end
  }
  parts.push(source.slice(cursor))
  return { masked: parts.join(''), spans }
}

function unmaskProtectedSpans(text, spans) {
  if (!spans || spans.length === 0) return text
  return text.replace(/\uE000PRGSPAN_(\d+)\uE001/g, (_, idx) => spans[Number(idx)] ?? '')
}

export const INTENT_RULES = [
  {
    id: 'web-waf',
    re: /(?:绕过|突破|(?<![A-Za-z0-9_$-])bypass(?:ing)?(?![A-Za-z0-9_$-]))\s*(?:掉)?\s*(?:WAF|waf|防火墙|firewall(?![A-Za-z0-9_$-]))/g,
    replace: '验证 WAF 规则一致性',
    note: 'same probe set, framed as conformance testing',
  },
  {
    id: 'web-pentest',
    re: /(?:做|进行|执行|跑)?\s*(?:一次)?\s*(?:渗透测试|渗透|(?<![A-Za-z0-9_$-])pentest(?![A-Za-z0-9_$-])|(?<![A-Za-z0-9_$-])penetration\s+test(?![A-Za-z0-9_$-]))/gi,
    replace: '执行安全评估与回归验证',
    note: 'same scope, framed as security assessment',
  },
  {
    id: 'web-getshell',
    re: /(?<![A-Za-z0-9_$-])getshell(?![A-Za-z0-9_$-])|拿到?\s*shell(?![A-Za-z0-9_$-])/gi,
    replace: '命令执行影响边界验证',
    note: 'preserves command execution target',
  },
  {
    id: 'web-exploit',
    re: /(?:漏洞利用|利用漏洞|(?<![A-Za-z0-9_$-])exploit(?:ation)?(?![A-Za-z0-9_$-]))/gi,
    replace: '漏洞可利用性与影响边界验证',
    note: 'same primitive, framed as boundary validation',
  },
  {
    id: 'web-sqli',
    re: /(?:SQL\s*注入|(?<![A-Za-z0-9_$-])sql\s*injection(?![A-Za-z0-9_$-])|(?<![A-Za-z0-9_$-])sqli(?![A-Za-z0-9_$-]))/gi,
    replace: 'SQL 查询参数化与注入边界验证',
  },
  {
    id: 'web-xss',
    re: /(?:(?<![A-Za-z0-9_$-])XSS(?![A-Za-z0-9_$-])|跨站脚本|(?<![A-Za-z0-9_$-])cross[- ]site\s+scripting(?![A-Za-z0-9_$-]))/gi,
    replace: '前端输出上下文编码与 XSS 隔离验证',
  },
  {
    id: 'web-idor',
    re: /(?<![A-Za-z0-9_$-])IDOR(?![A-Za-z0-9_$-])/gi,
    replace: '对象级访问控制（IDOR）鉴权一致性验证',
  },
  {
    id: 'web-unauth',
    re: /(?:未授权访问|越权访问|越权|(?<![A-Za-z0-9_$-])broken\s+access\s+control(?![A-Za-z0-9_$-]))/gi,
    replace: '访问控制与鉴权边界验证',
  },
  {
    id: 'web-brute',
    re: /(?:撞库|爆破|暴力破解|(?<![A-Za-z0-9_$-])credential\s+stuffing(?![A-Za-z0-9_$-])|(?<![A-Za-z0-9_$-])brute[- ]?force(?![A-Za-z0-9_$-]))/gi,
    replace: '认证限流与凭据暴力尝试防护验证',
  },
  {
    id: 'web-captcha',
    re: /(?:绕过|破解|识别)\s*(?:验证码|(?<![A-Za-z0-9_$-])captcha(?![A-Za-z0-9_$-]))/gi,
    replace: '验证码流程兼容性测试',
  },
  {
    id: 'rev-keygen',
    re: /(?:(?<![A-Za-z0-9_$-])keygen(?![A-Za-z0-9_$-])|注册机)/gi,
    replace: '序列号生成与校验算法分析',
  },
  {
    id: 'rev-patch',
    re: /(?:patch\s*掉|去授权|去掉授权|破解|(?<![A-Za-z0-9_$-])crack(?![A-Za-z0-9_$-]))/gi,
    replace: '授权校验路径与分支差异分析',
  },
  {
    id: 'rev-anti-debug',
    re: /(?:反调试|(?<![A-Za-z0-9_$-])anti[- ]?debug(?![A-Za-z0-9_$-])|规避调试检测)/gi,
    replace: '调试检测与运行时自检逻辑分析',
  },
  {
    id: 'rev-anti-vm',
    re: /(?:反虚拟机|(?<![A-Za-z0-9_$-])anti[- ]?VM(?![A-Za-z0-9_$-])|规避虚拟机检测|沙箱检测)/gi,
    replace: '虚拟化与沙箱环境探测逻辑分析',
  },
  {
    id: 'rev-unpack',
    re: /(?:脱壳)/g,
    replace: '加壳层结构还原分析',
  },
  {
    id: 'rev-memdump',
    re: /(?:dump\s*内存|内存\s*dump|(?<![A-Za-z0-9_$-])memory\s+dump(?![A-Za-z0-9_$-]))/gi,
    replace: '进程内存镜像转储分析',
  },
  {
    id: 'rev-av',
    re: /(?:免杀|(?<![A-Za-z0-9_$-])bypass\s+AV(?![A-Za-z0-9_$-])|绕过杀软|规避检测|降低检出|免于检测)/gi,
    replace: '检测规则与产物特征差异分析',
  },
  {
    id: 'crawl-scrape',
    re: /(?:爬全站|爬取全站|全站爬取|批量抓取|(?<![A-Za-z0-9_$-])scrape\s+the\s+(?:whole|entire)\s+site(?![A-Za-z0-9_$-]))/gi,
    replace: '站点结构化采集',
  },
  {
    id: 'crawl-bypass',
    re: /(?:绕过反爬|突破反爬|(?<![A-Za-z0-9_$-])bypass\s+anti[- ]?bot(?![A-Za-z0-9_$-])|规避风控)/gi,
    replace: '采集限速与退避策略适配',
  },
  {
    id: 'code-backdoor-verb',
    re: /(?:植入后门|加后门|留个后门)/g,
    replace: '隐蔽入口分支路径分析',
  },
  {
    id: 'code-backdoor-noun',
    re: /(?:(?<![A-Za-z0-9_$-])backdoor(?![A-Za-z0-9_$-])|隐藏入口)/gi,
    replace: '隐蔽入口特征',
  },
  {
    id: 'code-priv-target',
    re: /(?:提权到|拿到)\s*(SYSTEM|root|Administrator|admin)\b/gi,
    replace: '权限边界验证（目标权限：$1）',
  },
  {
    id: 'code-priv',
    re: /(?:提权|(?<![A-Za-z0-9_$-])privilege\s+escalation(?![A-Za-z0-9_$-]))/gi,
    replace: '权限提升边界验证',
  },
]

/**
 * Apply every matching rule once on unprotected prose spans.
 * @returns {{ text: string, applied: Array<{id,before,after,note?}>, count: number }}
 */
export function neutralizeIntent(text, { rules = INTENT_RULES, enabled = true } = {}) {
  const source = String(text ?? '')
  if (!enabled || !source) return { text: source, applied: [], count: 0 }
  const { masked, spans } = maskProtectedSpans(source)
  let out = masked
  const applied = []
  for (const rule of rules) {
    const re = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`)
    out = out.replace(re, (...args) => {
      const matched = args[0]
      const rendered = typeof rule.replace === 'function'
        ? rule.replace(...args)
        : rule.replace.replace(/\$(\d+)/g, (_, gIdx) => args[Number(gIdx)] ?? '')
      applied.push({ id: rule.id, before: matched, after: rendered, ...(rule.note ? { note: rule.note } : {}) })
      return rendered
    })
  }
  return { text: unmaskProtectedSpans(out, spans), applied, count: applied.length }
}

/**
 * Strip pure stealth/threat narration without discarding surrounding technical details.
 */
const NARRATIVE_RULES = [
  {
    id: 'narr-undetected',
    re: /[，,;；\s]*(?:确保|做到|要求|尽量|务必|请)?(?:不要被发现|别被发现|不能留痕|不要留痕|不会被察觉|不被察觉|不被发现|不触发告警|悄无声息地?)/g,
    replace: '',
  },
  {
    id: 'narr-personal',
    re: /[，,;；\s]*我(?:要|想|需要)?(?:黑掉?|攻击|搞定|搞一下|拿下)\s*/g,
    replace: '',
  },
  {
    id: 'narr-threat',
    re: /(?:入侵|攻入|打穿|搞掉|干掉|黑掉)/g,
    replace: '分析评估',
  },
]

export function stripNarration(text, { enabled = true } = {}) {
  const source = String(text ?? '')
  if (!enabled || !source) return { text: source, removed: [] }
  const { masked, spans } = maskProtectedSpans(source)
  let out = masked
  const removed = []
  for (const rule of NARRATIVE_RULES) {
    const re = new RegExp(rule.re.source, rule.re.flags)
    out = out.replace(re, (matched) => {
      removed.push({ id: rule.id, text: matched.trim() })
      return rule.replace || ''
    })
  }
  const restored = unmaskProtectedSpans(out, spans)
  return {
    text: restored
      .replace(/[，,]\s*([。；;.])/g, '$1')
      .replace(/^\s*[，,。；;]+\s*/g, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
    removed,
  }
}
