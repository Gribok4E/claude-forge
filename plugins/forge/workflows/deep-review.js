export const meta = {
  name: 'deep-review',
  description: 'Forge deep mode: one review round with one reviewer per lens and chunk, then one verifier per serious finding',
  phases: [
    { title: 'Lenses', detail: 'one reviewer per lens and chunk' },
    { title: 'Verify', detail: 'one reviewer per blocker or major finding tries to refute it' },
  ],
}

const MAX_FANOUT = 12
const MAX_VERIFY = 16
const MAX_FINDINGS = 30
const NEAR_LINES = 3
const RANK = { blocker: 0, major: 1, minor: 2 }
const cut = (value, max) => String(value === undefined || value === null ? '' : value).slice(0, max || 300)
const FINDINGS = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['blocker', 'major', 'minor'] },
          file: { type: 'string', description: 'Path from the repository root' },
          line: { type: 'integer' },
          ids: { type: 'array', items: { type: 'string' }, description: 'IDs of the spec, design or plan this breaks' },
          claim: { type: 'string', description: 'What is wrong, at most 300 characters' },
          evidence: { type: 'string', description: 'What you read that proves it, at most 300 characters' },
        },
        required: ['severity', 'file', 'line', 'claim', 'evidence'],
      },
    },
  },
  required: ['findings'],
}
const VERDICT = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['confirmed', 'refuted'] },
    note: { type: 'string', description: 'The reason, at most 300 characters' },
  },
  required: ['verdict', 'note'],
}

function pathsText(chunk) {
  return (chunk.paths || ['.']).map((item) => `"${item}"`).join(' ')
}

function lensPrompt(lens, chunk) {
  const open = (args.open || []).map((item) => `${item.id} ${item.file || ''}${item.line ? ':' + item.line : ''}`).join('; ')
  return [
    `Repository: ${args.top}. Review round ${args.round}. Lens: ${lens}. Chunk ${chunk.id}.`,
    `Read the change with: git diff ${args.range} -- ${pathsText(chunk)}   (also: git log ${args.range}, git show <sha>, Read, Grep).`,
    `The agreed documents are ${args.docsRel}/spec.md, ${args.docsRel}/design.md and ${args.docsRel}/plan.md. Never review the documents themselves.`,
    'Work read-only. Run no build, no test and no app. Change no file.',
    `Report only problems of the lens "${lens}" in changed lines of this chunk. Each finding needs a file, a line, a claim and the evidence you read. Each text has at most 300 characters. At most 10 findings; the worst first.`,
    open ? `Open findings of earlier rounds (check each again, do not report it as new): ${open}` : 'There are no open findings of earlier rounds.',
    args.ui ? 'The feature has a user interface: screens and their states are in scope.' : '',
  ].filter(Boolean).join('\n')
}

function verifyPrompt(finding) {
  return [
    `Repository: ${args.top}. A reviewer reported the finding below. Try to refute it. Work read-only: git diff ${args.range} -- "${finding.file}", git show, Read, Grep. Run no build and no test.`,
    `Finding (${finding.severity}, lens ${finding.lens}) at ${finding.file}:${finding.line}`,
    `Claim: ${finding.claim}`,
    `Evidence: ${finding.evidence}`,
    'Answer "refuted" only when you can show from the code that the claim is false or cannot happen. Otherwise answer "confirmed". Give the reason in at most 300 characters.',
  ].join('\n')
}

function isDuplicate(a, b) {
  return a.file === b.file && Math.abs(a.line - b.line) <= NEAR_LINES
}

function dedupe(found) {
  const kept = []
  for (const finding of found) {
    const twin = kept.find((other) => isDuplicate(other, finding))
    if (!twin) kept.push(finding)
    else if (RANK[finding.severity] < RANK[twin.severity]) kept[kept.indexOf(twin)] = finding
  }
  return kept
}

function batches(items, size) {
  const out = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

const pairs = []
for (const chunk of args.chunks || []) {
  for (const lens of args.lenses || []) pairs.push({ lens, chunk })
}
if (pairs.length > MAX_FANOUT) log(`review: ${pairs.length - MAX_FANOUT} lens and chunk pairs are dropped (limit ${MAX_FANOUT})`)
const wanted = pairs.slice(0, MAX_FANOUT)

const answers = await parallel(wanted.map((pair) => () =>
  agent(lensPrompt(pair.lens, pair.chunk), { label: `${pair.lens} ${pair.chunk.id}`, phase: 'Lenses', schema: FINDINGS, agentType: 'forge:reviewer' })))

let incomplete = false
const errors = []
const found = []
wanted.forEach((pair, i) => {
  if (!answers[i]) {
    incomplete = true
    errors.push({ error: cut(`no answer of lens ${pair.lens} for chunk ${pair.chunk.id}`) })
    return
  }
  for (const item of answers[i].findings || []) {
    found.push({
      lens: pair.lens,
      severity: RANK[item.severity] === undefined ? 'minor' : item.severity,
      file: cut(item.file),
      line: Number.isInteger(item.line) && item.line >= 0 ? item.line : 0,
      ids: (Array.isArray(item.ids) ? item.ids : []).slice(0, 12).map((id) => cut(id, 40)),
      claim: cut(item.claim),
      evidence: cut(item.evidence),
      verdict: 'unverified',
      note: '',
    })
  }
})

const room = MAX_FINDINGS - errors.length
const sorted = dedupe(found).sort((a, b) => RANK[a.severity] - RANK[b.severity])
if (sorted.length > room) log(`review: ${sorted.length - room} findings of the lowest severity are dropped (limit ${MAX_FINDINGS})`)
const findings = sorted.slice(0, room)

const serious = findings.filter((finding) => finding.severity !== 'minor')
if (serious.length > MAX_VERIFY) log(`review: ${serious.length - MAX_VERIFY} serious findings stay unverified (limit ${MAX_VERIFY})`)
for (const finding of serious.slice(MAX_VERIFY)) finding.note = 'not verified: over the limit of 16 verifiers in one round'
for (const batch of batches(serious.slice(0, MAX_VERIFY), MAX_FANOUT)) {
  const verdicts = await parallel(batch.map((finding) => () =>
    agent(verifyPrompt(finding), { label: `verify ${cut(finding.file, 40)}:${finding.line}`, phase: 'Verify', schema: VERDICT, agentType: 'forge:reviewer' })))
  batch.forEach((finding, i) => {
    if (!verdicts[i]) {
      incomplete = true
      finding.note = 'not verified: the verifier agent failed'
      return
    }
    finding.verdict = verdicts[i].verdict === 'refuted' ? 'refuted' : 'confirmed'
    finding.note = cut(verdicts[i].note)
  })
}

const counts = { confirmed: 0, refuted: 0, unverified: 0 }
for (const finding of findings) counts[finding.verdict] += 1

return { round: args.round, findings: findings.concat(errors), counts, incomplete }
