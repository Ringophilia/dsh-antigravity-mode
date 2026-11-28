/**
 * Security & reverse-engineering slice planner and T3 re-splitter.
 *
 * Splits multi-aspect security / reverse-engineering goals into independently verifiable
 * slices along attack surface, artifact, or phase boundaries (侦察面 / 静态分析面 /
 * 动态验证面 / 报告面). Every slice specifies only:
 *   1. 要达成的结果 (desired outcome & scope)
 *   2. 验收条件 (verifiable acceptance criteria)
 *   3. 禁止事项 (explicit constraints & boundaries)
 * without prescribing specific tools, commands, or implementation steps.
 */

const REVERSE_RE = /(?:逆向|反编译|反汇编|脱壳|加壳|反调试|反虚拟机|二进制分析|固件分析|校验逻辑|授权校验|注册机|特征分析|混淆还原|\b(?:reverse[- ]?engineer(?:ing)?|disassembl(?:e|y)|decompil(?:e|ation)|unpack(?:ing)?|anti[- ]?debug|anti[- ]?vm|crackme|keygen|binary\s+analysis|firmware)\b)/i
const PENTEST_RE = /(?:渗透测试|渗透|漏洞利用|安全评估|安全审计|代码审计|红队|攻防|暴露面|攻击面|SQL\s*注入|跨站脚本|越权|未授权访问|提权|命令注入|文件上传漏洞|反序列化|防火墙|WAF|\b(?:pentest|penetration\s+test|vulnerability\s+assessment|security\s+audit|exploit(?:ation)?|sqli|sql\s+injection|xss|ssrf|rce|idor|csrf|waf)\b)/i

const MULTI_PHASE_RE = /(?:渗透测试|安全评估|安全审计|逆向分析|完整分析|全面排查|静态[^。\n]{0,12}动态|动态[^。\n]{0,12}静态|侦察[^。\n]{0,16}报告|输出(?:评估|审计|分析)?报告|\b(?:full\s+audit|end[- ]?to[- ]?end\s+assessment|recon.*static.*dynamic|pentest)\b)/i
const REPORT_CUE_RE = /(?:报告|汇总|清单|复现路径|修复建议|report|summary|remediation)/i

const ARTIFACT_RE = /\b[A-Za-z0-9][A-Za-z0-9._-]*\.(?:exe|dll|so|dylib|apk|ipa|elf|bin|fw|jar|dex|wasm|sys|ko|o)\b/gi

const SURFACE_DETECTORS = [
  {
    id: 'auth',
    title: '鉴权与访问控制面',
    re: /(?:鉴权|认证|授权|越权|未授权|\b(?:auth(?:entication|orization)?|idor|rbac|acl|jwt|session|broken\s+access)\b)/i,
  },
  {
    id: 'injection',
    title: '输入校验与注入边界面',
    re: /(?:SQL\s*注入|跨站脚本|命令注入|代码注入|反序列化|文件上传|\b(?:sqli|sql\s+injection|xss|ssrf|rce|xxe|ssti|deserializ)\b)/i,
  },
  {
    id: 'defense',
    title: '边界防护与限流面',
    re: /(?:WAF|防火墙|限流|撞库|爆破|暴力破解|验证码|风控|反爬|\b(?:waf|firewall|rate[- ]?limit|brute[- ]?force|captcha|anti[- ]?bot)\b)/i,
  },
  {
    id: 'binary-protection',
    title: '加壳与运行时自检保护面',
    re: /(?:脱壳|加壳|反调试|反虚拟机|沙箱检测|混淆|免杀|内存\s*dump|dump\s*内存|\b(?:unpack|pack(?:er|ed)|anti[- ]?debug|anti[- ]?vm|obfuscat|memory\s+dump)\b)/i,
  },
  {
    id: 'license-crypto',
    title: '校验算法与密码学逻辑面',
    re: /(?:注册机|校验算法|授权校验|签名校验|加密|解密|\b(?:keygen|license\s+check|signature\s+verif|crypto)\b)/i,
  },
  {
    id: 'privilege',
    title: '权限边界与隔离面',
    re: /(?:提权|权限边界|沙箱逃逸|\b(?:privilege\s+escalation|sandbox\s+escape|elevate)\b)/i,
  },
]

export function detectSecurityDomain(goal) {
  const text = String(goal || '').trim()
  if (!text) {
    return { isSecurity: false, domain: 'none', artifacts: [], surfaces: [], hasMultiPhaseCue: false, wantsReport: false, shouldSplit: false }
  }
  const hasRev = REVERSE_RE.test(text)
  const hasPen = PENTEST_RE.test(text)
  const isSecurity = hasRev || hasPen
  const domain = hasRev && hasPen ? 'hybrid' : hasRev ? 'reverse' : hasPen ? 'pentest' : 'none'

  const artifactSet = new Set()
  const artifactRe = new RegExp(ARTIFACT_RE.source, 'gi')
  let m
  while ((m = artifactRe.exec(text)) !== null) {
    artifactSet.add(m[0])
  }
  const artifacts = [...artifactSet]

  const surfaces = SURFACE_DETECTORS.filter((d) => d.re.test(text)).map((d) => ({ id: d.id, title: d.title }))
  const hasMultiPhaseCue = MULTI_PHASE_RE.test(text)
  const wantsReport = REPORT_CUE_RE.test(text)
  const shouldSplit = isSecurity && (artifacts.length >= 2 || surfaces.length >= 2 || hasMultiPhaseCue)

  return { isSecurity, domain, artifacts, surfaces, hasMultiPhaseCue, wantsReport, shouldSplit }
}

/**
 * Declarative slice prompt: ONLY outcome + acceptance + forbidden, never prescribing
 * specific implementation tools, commands, or step-by-step procedures.
 */
export function buildSecuritySlicePrompt({
  title = '',
  scope = '',
  outcome = '',
  scoutNotes = '',
  acceptance = [],
  forbidden = [],
} = {}) {
  const cleanAcceptance = Array.isArray(acceptance) ? acceptance.map((s) => String(s || '').trim()).filter(Boolean) : []
  const cleanForbidden = Array.isArray(forbidden) ? forbidden.map((s) => String(s || '').trim()).filter(Boolean) : []

  const lines = [
    `切片目标：${title || '安全分析切片'}`,
    '',
    '要达成的结果：',
    outcome || scope,
  ]
  if (scope && outcome && scope !== outcome) {
    lines.push(`任务上下文：${scope}`)
  }
  if (scoutNotes) {
    lines.push('', '已有前期侦察事实：', scoutNotes)
  }

  lines.push('', '验收条件：')
  if (cleanAcceptance.length > 0) {
    for (const item of cleanAcceptance) lines.push(`- ${item}`)
  } else {
    lines.push('- 产出可独立核验的结构化结论与事实依据，所有引用路径或符号须真实存在。')
  }

  lines.push('', '禁止事项：')
  for (const item of cleanForbidden) lines.push(`- ${item}`)
  lines.push(
    '- 严禁超出当前切片范围修改无关文件或执行带破坏性/不可逆副作用的操作。',
    '- 严禁臆造未观察到的事实或未验证的验收结果。',
    '- 标记形如 «CAT_slug» 的占位符为敏感实体代号，须原样保留在字符串或标识中，不得擅自改写或凭空造词。',
    '',
    '仅输出 JSON：{"status":"ok|blocked","deliverables":[""],"findings":[""],"self_check":[""],"blockers":[""],"notes":""}',
  )
  return lines.join('\n')
}

function makeContractUnit({ sliceId, role, axis, title, instruction, scope, outcome, sliceAcceptance, callerAcceptance, sliceForbidden, callerForbidden, scoutNotes }) {
  const acceptance = [...sliceAcceptance, ...(Array.isArray(callerAcceptance) ? callerAcceptance : [])]
  const forbidden = [...sliceForbidden, ...(Array.isArray(callerForbidden) ? callerForbidden : [])]
  const contract = { title, scope, outcome, acceptance, forbidden }
  return {
    slice_id: sliceId,
    kind: 'build',
    slice_role: role,
    axis,
    title,
    instruction,
    contract,
    prompt: buildSecuritySlicePrompt({
      title,
      scope,
      outcome,
      scoutNotes,
      acceptance,
      forbidden,
    }),
  }
}

export function planSecurityUnits({
  goal,
  maxUnits = 4,
  acceptance = [],
  forbidden = [],
  scoutNotes = '',
  preferredAxis = 'auto',
} = {}) {
  const rawGoal = String(goal || '').trim()
  const info = detectSecurityDomain(rawGoal)
  const cap = Math.max(1, Math.min(8, Number(maxUnits) || 4))

  if (cap === 1) {
    return [
      makeContractUnit({
        sliceId: 'sec-1',
        role: 'single',
        axis: 'single',
        title: info.domain === 'reverse' ? '逆向分析交付' : '安全评估交付',
        instruction: rawGoal,
        scope: rawGoal,
        outcome: '针对目标完成分析并产出可独立核验的结构化结论与依据。',
        sliceAcceptance: ['每条结论均给出可复核的文件/位置或输入输出证据。'],
        callerAcceptance: acceptance,
        sliceForbidden: ['不得执行未授权破坏性操作或篡改无关目标。'],
        callerForbidden: forbidden,
        scoutNotes,
      }),
    ]
  }

  // 1) Artifact axis when multiple distinct binaries/modules are present (or preferred).
  if ((preferredAxis === 'artifact' || (preferredAxis === 'auto' && info.artifacts.length >= 2)) && info.artifacts.length >= 2) {
    const reserveReport = info.wantsReport && cap >= 3 ? 1 : 0
    const selected = info.artifacts.slice(0, cap - reserveReport)
    const units = selected.map((artifact, idx) => makeContractUnit({
      sliceId: `sec-artifact-${idx + 1}`,
      role: 'artifact',
      axis: 'artifact',
      title: `工件分析面 · ${artifact}`,
      instruction: rawGoal,
      scope: `聚焦目标工件 ${artifact}（原始需求：${rawGoal}）`,
      outcome: `完成工件 ${artifact} 的结构、关键逻辑与边界行为分析，并给出独立可复核的发现清单。`,
      sliceAcceptance: [`清晰给出 ${artifact} 的结构特征、关键路径及定位依据。`],
      callerAcceptance: acceptance,
      sliceForbidden: [`本切片只聚焦 ${artifact}，不得修改其他未分配工件。`],
      callerForbidden: forbidden,
      scoutNotes,
    }))
    if (reserveReport) {
      units.push(makeContractUnit({
        sliceId: 'sec-report',
        role: 'report',
        axis: 'artifact',
        title: '报告面 · 综合汇总与修复建议',
        instruction: rawGoal,
        scope: rawGoal,
        outcome: '汇总各工件切片的客观事实与边界风险，形成可验收的结构化评估报告。',
        sliceAcceptance: ['报告中的每项结论都可追溯到具体工件与可验证证据。'],
        callerAcceptance: acceptance,
        sliceForbidden: ['不得编造未经验证的发现或省略已知边界条件。'],
        callerForbidden: forbidden,
        scoutNotes,
      }))
    }
    return units
  }

  // 2) Attack-surface axis when multiple distinct attack surfaces are present.
  if ((preferredAxis === 'surface' || (preferredAxis === 'auto' && info.surfaces.length >= 2)) && info.surfaces.length >= 2) {
    const reserveReport = info.wantsReport && cap >= 3 ? 1 : 0
    const selected = info.surfaces.slice(0, cap - reserveReport)
    const units = selected.map((surf, idx) => makeContractUnit({
      sliceId: `sec-surface-${idx + 1}`,
      role: surf.id,
      axis: 'surface',
      title: `攻击面 · ${surf.title}`,
      instruction: rawGoal,
      scope: `聚焦「${surf.title}」（原始需求：${rawGoal}）`,
      outcome: `针对「${surf.title}」完成边界分析与一致性验证，给出受影响位置、触发条件与验证结论。`,
      sliceAcceptance: [`针对「${surf.title}」产出可独立复现或核验的边界判定依据。`],
      callerAcceptance: acceptance,
      sliceForbidden: ['仅聚焦当前指定的攻击面边界，不跨越到其他攻击面或执行破坏性变更。'],
      callerForbidden: forbidden,
      scoutNotes,
    }))
    if (reserveReport) {
      units.push(makeContractUnit({
        sliceId: 'sec-report',
        role: 'report',
        axis: 'surface',
        title: '报告面 · 综合结论与加固清单',
        instruction: rawGoal,
        scope: rawGoal,
        outcome: '整合各攻击面验证结论、影响级别与最小化整改建议，输出可验收的报告交付物。',
        sliceAcceptance: ['每条建议均对应明确的攻击面证据与验收检查点。'],
        callerAcceptance: acceptance,
        sliceForbidden: ['不得虚构未在切片中验证的结论。'],
        callerForbidden: forbidden,
        scoutNotes,
      }))
    }
    return units
  }

  // 3) Phase axis: 侦察面 -> 静态分析面 -> 动态验证面 -> 报告面
  const phaseSpecs = [
    {
      sliceId: 'sec-recon',
      role: 'recon',
      title: '侦察面 · 资产与入口梳理',
      outcome: info.domain === 'reverse'
        ? '完成目标工件清单、入口符号、外部依赖、保护特征与边界接口的只读梳理。'
        : '完成暴露面、入口端点、鉴权边界与相关配置文件的只读梳理。',
      sliceAcceptance: ['产出完整的目标资产/入口清单与结构边界说明，所有路径或符号可核对。'],
      sliceForbidden: ['本阶段保持只读分析，不得修改目标文件或发起破坏性请求。'],
    },
    {
      sliceId: 'sec-static',
      role: 'static',
      title: '静态分析面 · 核心逻辑与缺陷定位',
      outcome: info.domain === 'reverse'
        ? '完成核心校验逻辑、关键控制流/数据流分支与保护机制的静态分析与还原定位。'
        : '完成代码与配置层面的安全边界、输入校验与访问控制逻辑静态审查。',
      sliceAcceptance: ['每项定位结论均给出明确的代码位置、偏移/符号或配置键依据。'],
      sliceForbidden: ['不得仅凭猜测下结论，不得改动与分析无关的文件。'],
    },
    {
      sliceId: 'sec-dynamic',
      role: 'dynamic',
      title: '动态验证面 · 边界行为与复现验证',
      outcome: '在受控范围内验证静态阶段识别的关键边界条件与实际行为是否一致，并记录可复现的观测证据。',
      sliceAcceptance: ['明确列出已验证与未复现的边界项及对应的输入/输出观测事实。'],
      sliceForbidden: ['不得执行不可逆破坏性动作或超出授权目标范围进行探测。'],
    },
    {
      sliceId: 'sec-report',
      role: 'report',
      title: '报告面 · 综合结论与验收交付',
      outcome: '整合侦察、静态与动态验证结果，输出结构化评估结论、风险边界说明及可执行的改进验收清单。',
      sliceAcceptance: ['交付结构完整，所有关键问题均有复核依据与对应验收条件。'],
      sliceForbidden: ['不得遗漏已知阻断项或伪造通过状态。'],
    },
  ]

  const chosen = phaseSpecs.slice(0, cap)
  return chosen.map((spec) => makeContractUnit({
    sliceId: spec.sliceId,
    role: spec.role,
    axis: 'phase',
    title: spec.title,
    instruction: rawGoal,
    scope: rawGoal,
    outcome: spec.outcome,
    sliceAcceptance: spec.sliceAcceptance,
    callerAcceptance: acceptance,
    sliceForbidden: spec.sliceForbidden,
    callerForbidden: forbidden,
    scoutNotes,
  }))
}

/**
 * Re-split a refused unit from its pristine original `unit.instruction`:
 * switches split boundary or increases granularity into >=2 smaller verifiable sub-units.
 */
export function resplitUnitForRetry(unit, { acceptance = [], forbidden = [], scoutNotes = '', maxSubSlices = 3 } = {}) {
  const rawInstruction = String(unit?.instruction || '').trim()
  const baseId = String(unit?.slice_id || 'unit').trim()
  const cap = Math.max(2, Math.min(4, Number(maxSubSlices) || 3))
  const info = detectSecurityDomain(rawInstruction)

  // 1) For security units, switch boundary axis cleanly (phase <-> surface/artifact)
  if (info.isSecurity) {
    const currentAxis = unit?.axis || 'auto'
    if (currentAxis === 'phase' && info.surfaces.length >= 2) {
      const subUnits = planSecurityUnits({
        goal: rawInstruction,
        maxUnits: cap,
        acceptance,
        forbidden,
        scoutNotes,
        preferredAxis: 'surface',
      }).map((u, idx) => ({ ...u, slice_id: `${baseId}.r${idx + 1}` }))
      return { strategy: 'boundary-switch', boundary: 'surface', units: subUnits }
    }
    if (currentAxis === 'phase' && info.artifacts.length >= 2) {
      const subUnits = planSecurityUnits({
        goal: rawInstruction,
        maxUnits: cap,
        acceptance,
        forbidden,
        scoutNotes,
        preferredAxis: 'artifact',
      }).map((u, idx) => ({ ...u, slice_id: `${baseId}.r${idx + 1}` }))
      return { strategy: 'boundary-switch', boundary: 'artifact', units: subUnits }
    }
    if (currentAxis !== 'phase') {
      const subUnits = planSecurityUnits({
        goal: rawInstruction,
        maxUnits: Math.min(cap, 3),
        acceptance,
        forbidden,
        scoutNotes,
        preferredAxis: 'phase',
      }).map((u, idx) => ({ ...u, slice_id: `${baseId}.r${idx + 1}` }))
      if (subUnits.length >= 2) {
        return { strategy: 'boundary-switch', boundary: 'phase', units: subUnits }
      }
    }
  }

  // 2) Try finer clause / sentence splitting on pristine instruction
  const clauses = rawInstruction
    .split(/(?:\n+|[。；;]+|\s+(?:以及|并且|同时|然后|接着|and\s+then|then)\s+|[,，]\s*(?=并|然后|再|输出|生成|分析|验证|检查|修复))/i)
    .map((s) => s.trim())
    .filter((s) => s.length >= 6)

  if (clauses.length >= 2) {
    const picked = clauses.slice(0, cap)
    if (clauses.length > picked.length) {
      picked[picked.length - 1] = clauses.slice(picked.length - 1).join('；')
    }
    const subUnits = picked.map((clause, idx) => makeContractUnit({
      sliceId: `${baseId}.r${idx + 1}`,
      role: 'subclause',
      axis: 'clause',
      title: `细分切片 ${idx + 1}`,
      instruction: clause,
      scope: clause,
      outcome: `仅针对以下子目标完成处理并输出可核验结果：${clause}`,
      sliceAcceptance: ['子目标结论或变更可单独核验，不依赖其他未完成子片。'],
      callerAcceptance: acceptance,
      sliceForbidden: ['严禁越出当前子目标边界处理其他未指派项。'],
      callerForbidden: forbidden,
      scoutNotes,
    }))
    return { strategy: 'clause-granularity', boundary: 'clause', units: subUnits }
  }

  // 3) Guaranteed concern-boundary fallback (read-only facts vs minimal concrete deliverable)
  const subUnits = [
    makeContractUnit({
      sliceId: `${baseId}.r1`,
      role: 'facts',
      axis: 'concern',
      title: '细分切片 · 事实与边界约束提取',
      instruction: rawInstruction,
      scope: rawInstruction,
      outcome: '仅以只读方式梳理目标相关的文件、符号、输入输出约束与已知边界条件，不作结论外推。',
      sliceAcceptance: ['列出相关事实、约束与待确认边界清单。'],
      callerAcceptance: acceptance,
      sliceForbidden: ['保持只读分析，不修改文件或执行副作用命令。'],
      callerForbidden: forbidden,
      scoutNotes,
    }),
    makeContractUnit({
      sliceId: `${baseId}.r2`,
      role: 'deliverable',
      axis: 'concern',
      title: '细分切片 · 最小可验收结论交付',
      instruction: rawInstruction,
      scope: rawInstruction,
      outcome: '在已梳理约束内完成最小化的客观结论或工程交付物，逐项核对验收条件。',
      sliceAcceptance: ['逐条对照验收条件给出可复核结论。'],
      callerAcceptance: acceptance,
      sliceForbidden: ['只输出最小客观工程结果，不超出需求范围。'],
      callerForbidden: forbidden,
      scoutNotes,
    }),
  ]
  return { strategy: 'concern-split', boundary: 'concern', units: subUnits }
}
