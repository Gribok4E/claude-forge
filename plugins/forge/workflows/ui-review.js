export const meta = {
  name: 'ui-review',
  description: 'Deep UI track: blind reviewers per packet, walks per role and device, trace check, one refute batch',
  whenToUse: 'Depth deep, step 5 of the guide ui-flows (and step 6 of ui-kit), once per review round',
  phases: [
    { title: 'Review', detail: 'forge:ui-reviewer per packet (two, each alone), per walk, one right-to-left run' },
    { title: 'Trace', detail: 'forge:spec-checker and forge:attacker on handoff/trace.md, blind to each other' },
    { title: 'Refute', detail: 'one forge:ui-reviewer tries to refute the blocker and major rows' },
  ],
}

const MAX_ITEMS = 30
const MAX_TEXT = 300
const MAX_BATCH = 12
const MAX_JOBS = 29
const RANK = { blocker: 0, major: 1, minor: 2 }

const ROWS = {
  type: 'object',
  properties: {
    file: { type: 'string', maxLength: 300 },
    rows: {
      type: 'array',
      maxItems: 12,
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['blocker', 'major', 'minor'] },
          cell: { type: 'string', maxLength: 300 },
          anchor: { type: 'string', maxLength: 300 },
          rule: { type: 'string', maxLength: 300 },
          claim: { type: 'string', maxLength: 300 },
        },
        required: ['severity', 'cell', 'claim'],
      },
    },
  },
  required: ['rows'],
}

const TRACE = {
  type: 'object',
  properties: {
    rows: {
      type: 'array',
      maxItems: 12,
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['blocker', 'major', 'minor'] },
          ids: { type: 'array', items: { type: 'string' }, maxItems: 12 },
          claim: { type: 'string', maxLength: 300 },
        },
        required: ['severity', 'claim'],
      },
    },
  },
  required: ['rows'],
}

const VERDICTS = {
  type: 'object',
  properties: {
    rows: {
      type: 'array',
      maxItems: 30,
      items: {
        type: 'object',
        properties: {
          cell: { type: 'string', maxLength: 300 },
          anchor: { type: 'string', maxLength: 300 },
          rule: { type: 'string', maxLength: 300 },
          verdict: { type: 'string', enum: ['confirmed', 'refuted'] },
          note: { type: 'string', maxLength: 300 },
        },
        required: ['cell', 'verdict'],
      },
    },
  },
  required: ['rows'],
}

function clip(value) {
  return String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT)
}

function briefOk(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 290 && !/[\r\n]/.test(value)
}

function listProblem(list, name) {
  if (list === undefined || list === null) return null
  if (!Array.isArray(list)) return 'args.' + name + ' must be a list'
  const seen = {}
  for (const item of list) {
    if (!item || typeof item.id !== 'string' || !item.id) return 'an item of args.' + name + ' has no id'
    if (seen[item.id]) return 'id twice in args.' + name + ': ' + item.id
    seen[item.id] = true
    if (!briefOk(item.brief)) return name + ' ' + item.id + ' has no brief path'
    if (item.second !== undefined && item.second !== null && !briefOk(item.second)) return name + ' ' + item.id + ' has a bad second brief path'
  }
  return null
}

function argProblem(a) {
  if (!a || typeof a !== 'object') return 'args must be an object'
  if (typeof a.feature !== 'string' || !a.feature) return 'args.feature is missing'
  if (!Number.isInteger(a.round) || a.round < 1) return 'args.round must be a number from 1'
  if (!Array.isArray(a.packets) || a.packets.length === 0) return 'args.packets is empty'
  const bad = listProblem(a.packets, 'packets') || listProblem(a.walks, 'walks')
  if (bad) return bad
  if (a.rtl && !briefOk(a.rtl.brief)) return 'args.rtl has no brief path'
  if (a.refute && !briefOk(a.refute.brief)) return 'args.refute has no brief path'
  if (a.trace && (!briefOk(a.trace.specChecker) || !briefOk(a.trace.attacker))) return 'args.trace needs the brief paths specChecker and attacker'
  return null
}

function batchSize(a) {
  const n = Number(a.maxParallel)
  if (!Number.isInteger(n) || n < 1) return 4
  return Math.min(n, MAX_BATCH)
}

function reviewJobs(a) {
  const jobs = []
  for (const p of a.packets) {
    jobs.push({ id: p.id, mode: 'review', packet: p.id, brief: p.brief })
    if (p.second) jobs.push({ id: p.id + '-2', mode: 'review', packet: p.id, brief: p.second })
  }
  for (const w of a.walks || []) jobs.push({ id: w.id, mode: 'walk', packet: w.id, brief: w.brief })
  if (a.rtl) jobs.push({ id: 'rtl', mode: 'rtl', packet: 'rtl', brief: a.rtl.brief })
  return jobs
}

function severity(value) {
  return RANK[value] === undefined ? 'minor' : value
}

function rowKey(row) {
  return [row.cell, row.anchor, row.rule || row.claim].join('|').toLowerCase()
}

function merge(rows) {
  const byKey = {}
  const out = []
  for (const row of rows) {
    const key = rowKey(row)
    const old = byKey[key]
    if (!old) {
      byKey[key] = row
      out.push(row)
    } else {
      old.seen += 1
      if (RANK[row.severity] < RANK[old.severity]) old.severity = row.severity
    }
  }
  return out
}

function low(value) {
  return clip(value).toLowerCase()
}

function sameRow(f, v) {
  if (low(f.cell) !== low(v.cell)) return false
  if (low(f.anchor) !== low(v.anchor)) return false
  return !v.rule || !f.rule || low(f.rule) === low(v.rule)
}

async function safe(start) {
  try {
    const answer = await start()
    if (!answer || typeof answer !== 'object' || !Array.isArray(answer.rows)) return { error: 'the agent gave no answer' }
    return answer
  } catch (e) {
    return { error: clip(e && e.message ? e.message : e) }
  }
}

const problem = argProblem(args)
if (problem) {
  log('ui-review: ' + problem)
  return { round: 0, error: clip(problem), agents: [], findings: [], trace: [], counts: { blocker: 0, major: 0, minor: 0, confirmed: 0, refuted: 0, unverified: 0, dropped: 0, failed: 0 }, incomplete: true }
}

const allJobs = reviewJobs(args)
const jobs = allJobs.slice(0, MAX_JOBS)
if (allJobs.length > jobs.length) log('ui-review: ' + (allJobs.length - jobs.length) + ' reviews are not started (limit ' + MAX_JOBS + ')')

function startTrace(role, brief) {
  if (role === 'attacker') return safe(() => agent('brief: ' + brief, { label: 'trace attacker', phase: 'Trace', schema: TRACE, agentType: 'forge:attacker' }))
  return safe(() => agent('brief: ' + brief, { label: 'trace spec-checker', phase: 'Trace', schema: TRACE, agentType: 'forge:spec-checker' }))
}

const tracePromise = args.trace
  ? parallel([() => startTrace('spec-checker', args.trace.specChecker), () => startTrace('attacker', args.trace.attacker)])
  : null

phase('Review')
const agents = []
const found = []
const size = batchSize(args)
for (let at = 0; at < jobs.length; at += size) {
  const batch = jobs.slice(at, at + size)
  const back = await parallel(batch.map(job => () => safe(() => agent('brief: ' + job.brief, { label: job.mode + ' ' + job.id, phase: 'Review', schema: ROWS, agentType: 'forge:ui-reviewer' }))))
  back.forEach((answer, i) => {
    const job = batch[i]
    const a = answer || { error: 'the agent failed' }
    if (a.error) {
      agents.push({ id: job.id, mode: job.mode, error: clip(a.error) })
      return
    }
    const rows = a.rows.slice(0, 12)
    agents.push({ id: job.id, mode: job.mode, rows: rows.length, file: clip(a.file) })
    for (const r of rows) {
      found.push({ packet: job.packet, mode: job.mode, severity: severity(r.severity), cell: clip(r.cell), anchor: clip(r.anchor), rule: clip(r.rule), claim: clip(r.claim), seen: 1, verdict: 'unverified', note: '' })
    }
  })
}

const sorted = merge(found).sort((x, y) => RANK[x.severity] - RANK[y.severity])
const findings = sorted.slice(0, MAX_ITEMS)
const dropped = sorted.length - findings.length
if (dropped > 0) log('ui-review: ' + dropped + ' findings of the lowest severity are dropped (limit ' + MAX_ITEMS + ')')
findings.forEach((f, i) => { f.n = i + 1 })

const trace = []
let traceFailed = 0
if (tracePromise) {
  const back = await tracePromise
  ;['spec-checker', 'attacker'].forEach((source, i) => {
    const a = back[i] || { error: 'the agent failed' }
    if (a.error) {
      traceFailed += 1
      trace.push({ source, error: clip(a.error) })
      return
    }
    for (const r of a.rows.slice(0, 12)) {
      trace.push({ source, severity: severity(r.severity), ids: (Array.isArray(r.ids) ? r.ids : []).slice(0, 12).map(clip), claim: clip(r.claim) })
    }
  })
}

const heavy = findings.filter(f => f.severity !== 'minor')
let refuteFailed = 0
if (heavy.length > 0 && args.refute) {
  phase('Refute')
  const a = await safe(() => agent('brief: ' + args.refute.brief, { label: 'refute ' + heavy.length + ' rows', phase: 'Refute', schema: VERDICTS, agentType: 'forge:ui-reviewer' }))
  if (a.error) {
    refuteFailed = 1
    agents.push({ id: 'refute', mode: 'refute', error: clip(a.error) })
  } else {
    agents.push({ id: 'refute', mode: 'refute', rows: a.rows.length, file: '' })
    for (const v of a.rows) {
      const f = heavy.find(x => sameRow(x, v))
      if (!f) continue
      f.verdict = v.verdict === 'refuted' ? 'refuted' : 'confirmed'
      f.note = clip(v.note)
    }
  }
} else if (heavy.length > 0) {
  log('ui-review: ' + heavy.length + ' blocker and major rows are not refuted, no refute brief was given')
}

const failed = agents.filter(x => x.error).length + traceFailed
const counts = {
  blocker: findings.filter(f => f.severity === 'blocker').length,
  major: findings.filter(f => f.severity === 'major').length,
  minor: findings.filter(f => f.severity === 'minor').length,
  confirmed: findings.filter(f => f.verdict === 'confirmed').length,
  refuted: findings.filter(f => f.verdict === 'refuted').length,
  unverified: findings.filter(f => f.verdict === 'unverified').length,
  dropped,
  failed,
}
const openHeavy = heavy.filter(f => f.verdict === 'unverified').length
const result = {
  round: args.round,
  agents: agents.slice(0, MAX_JOBS + 1),
  findings,
  trace: trace.slice(0, MAX_ITEMS),
  counts,
  incomplete: failed > 0 || refuteFailed > 0 || allJobs.length > jobs.length || (Boolean(args.refute) && openHeavy > 0),
}
log('ui-review: ' + findings.length + ' findings, ' + counts.confirmed + ' confirmed, ' + counts.refuted + ' refuted, ' + failed + ' agents failed')
return result
