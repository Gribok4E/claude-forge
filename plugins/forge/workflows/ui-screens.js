export const meta = {
  name: 'ui-screens',
  description: 'Deep UI track: one designer per screen cluster in parallel, then one kit-add batch',
  whenToUse: 'Depth deep, after the gate ui-kit, step 2 and step 4 of the guide ui-flows',
  phases: [
    { title: 'Screens', detail: 'one forge:designer per cluster, one for emails, print and export' },
    { title: 'Kit additions', detail: 'one forge:designer for all lines of kit/requests.json' },
  ],
}

const MAX_ITEMS = 30
const MAX_TEXT = 300
const MAX_BATCH = 12

const ANSWER = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['DONE', 'NEEDS_KIT_CHANGE', 'NOT_DONE'] },
    files: { type: 'array', items: { type: 'string' }, maxItems: 30 },
    requests: { type: 'integer', minimum: 0 },
    note: { type: 'string', maxLength: 300 },
  },
  required: ['status', 'files', 'requests', 'note'],
}

function clip(value) {
  return String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT)
}

function briefOk(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 290 && !/[\r\n]/.test(value)
}

function argProblem(a) {
  if (!a || typeof a !== 'object') return 'args must be an object'
  if (typeof a.feature !== 'string' || !a.feature) return 'args.feature is missing'
  if (!Array.isArray(a.clusters) || a.clusters.length === 0) return 'args.clusters is empty'
  if (a.clusters.length > MAX_ITEMS) return 'args.clusters has more than ' + MAX_ITEMS + ' items'
  const seen = {}
  for (const c of a.clusters) {
    if (!c || typeof c.id !== 'string' || !c.id) return 'a cluster has no id'
    if (seen[c.id]) return 'cluster id twice: ' + c.id
    if (c.id === 'nonscreen' || c.id === 'kit-add') return 'cluster id is reserved: ' + c.id
    seen[c.id] = true
    if (!briefOk(c.brief)) return 'cluster ' + c.id + ' has no brief path'
  }
  if (a.nonscreen && !briefOk(a.nonscreen.brief)) return 'args.nonscreen has no brief path'
  if (a.kitAdd && !briefOk(a.kitAdd.brief)) return 'args.kitAdd has no brief path'
  return null
}

function batchSize(a) {
  const n = Number(a.maxParallel)
  if (!Number.isInteger(n) || n < 1) return 4
  return Math.min(n, MAX_BATCH)
}

function shape(id, answer) {
  if (!answer || typeof answer !== 'object') return { id, error: 'the agent gave no answer' }
  if (answer.error) return { id, error: clip(answer.error) }
  return {
    id,
    status: ['DONE', 'NEEDS_KIT_CHANGE', 'NOT_DONE'].includes(answer.status) ? answer.status : 'NOT_DONE',
    files: (Array.isArray(answer.files) ? answer.files : []).slice(0, MAX_ITEMS).map(clip),
    requests: Number.isInteger(answer.requests) && answer.requests > 0 ? answer.requests : 0,
    note: clip(answer.note),
  }
}

async function safe(id, start) {
  try {
    return shape(id, await start())
  } catch (e) {
    return { id, error: clip(e && e.message ? e.message : e) }
  }
}

const problem = argProblem(args)
if (problem) {
  log('ui-screens: ' + problem)
  return { round: 0, error: clip(problem), clusters: [], nonscreen: null, kitAdd: null, counts: { done: 0, notDone: 0, failed: 0, files: 0, requests: 0 }, incomplete: true }
}

phase('Screens')
const jobs = args.clusters.map(c => ({ id: c.id, brief: c.brief }))
if (args.nonscreen) jobs.push({ id: 'nonscreen', brief: args.nonscreen.brief })

const answers = []
let size = batchSize(args)
let at = 0
while (at < jobs.length) {
  const batch = jobs.slice(at, at + size)
  at += batch.length
  const back = await parallel(batch.map(job => () => safe(job.id, () => agent('brief: ' + job.brief, { label: 'designer ' + job.id, phase: 'Screens', schema: ANSWER, agentType: 'forge:designer' }))))
  back.forEach((row, i) => answers.push(row || { id: batch[i].id, error: 'the agent failed' }))
  if (answers.slice(-batch.length).some(r => r.error) && size > 1) {
    size = Math.max(1, Math.floor(size / 2))
    log('ui-screens: an agent failed, next batches run ' + size + ' at once')
  }
}

const clusters = answers.filter(r => r.id !== 'nonscreen' || !args.nonscreen)
const nonscreen = args.nonscreen ? answers.find(r => r.id === 'nonscreen') : null
const good = answers.filter(r => !r.error)
const requests = good.reduce((sum, r) => sum + r.requests, 0)

let kitAdd = null
if (args.kitAdd && requests > 0) {
  phase('Kit additions')
  kitAdd = await safe('kit-add', () => agent('brief: ' + args.kitAdd.brief, { label: 'designer kit-add', phase: 'Kit additions', schema: ANSWER, agentType: 'forge:designer' }))
} else if (requests > 0) {
  log('ui-screens: ' + requests + ' kit requests wait, no kit-add brief was given')
}

const all = kitAdd ? answers.concat([kitAdd]) : answers
const counts = {
  done: all.filter(r => r.status === 'DONE').length,
  notDone: all.filter(r => !r.error && r.status !== 'DONE').length,
  failed: all.filter(r => r.error).length,
  files: all.reduce((sum, r) => sum + (r.files ? r.files.length : 0), 0),
  requests,
}
const result = { round: Number.isInteger(args.round) ? args.round : 1, clusters, nonscreen, kitAdd, counts, incomplete: counts.failed > 0 }
log('ui-screens: ' + counts.done + ' done, ' + counts.notDone + ' not done, ' + counts.failed + ' failed')
return result
