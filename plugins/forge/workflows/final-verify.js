export const meta = {
  name: 'final-verify',
  description: 'Forge deep mode: check that each test proves its acceptance criterion, and walk the manual test guide',
  phases: [
    { title: 'Proof', detail: 'one reviewer per group of acceptance criteria' },
    { title: 'Walk', detail: 'one agent follows the manual test guide against the local stack' },
  ],
}

const MAX_GROUPS = 8
const MAX_ACS = 30
const MAX_STEPS = 30
const cut = (value, max) => String(value === undefined || value === null ? '' : value).slice(0, max || 300)
const PROOF = {
  type: 'object',
  properties: {
    acs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          verdict: { type: 'string', enum: ['proven', 'weak', 'missing'] },
          note: { type: 'string', description: 'The reason, at most 300 characters' },
          ref: { type: 'string', description: 'path:line of the test, or an empty text' },
        },
        required: ['id', 'verdict', 'note'],
      },
    },
  },
  required: ['acs'],
}
const WALK = {
  type: 'object',
  properties: {
    walk: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          step: { type: 'string', description: 'The step as the guide numbers it, at most 300 characters' },
          result: { type: 'string', enum: ['ok', 'failed', 'skipped'] },
          note: { type: 'string', description: 'What you saw, at most 300 characters' },
        },
        required: ['step', 'result', 'note'],
      },
    },
  },
  required: ['walk'],
}

function proofPrompt(group) {
  return [
    `Repository: ${args.top} at commit ${args.head}. Work read-only: Read, Grep, "git show". Run no build and no test. Change no file.`,
    `Acceptance criteria to check: ${group.acs.join(' ')}. Their text is in ${args.docsRel}/spec.md.`,
    (group.tests || []).length > 0 ? `Tests named for them: ${group.tests.join(', ')}` : 'Find their tests with Grep for each AC- ID in the test folders.',
    (group.paths || []).length > 0 ? `Code under test: ${group.paths.join(', ')}` : '',
    'For each criterion: "proven" when a test would fail if the criterion were broken; "weak" when a test exists but would still pass with the criterion broken (no real assert, mocked away, wrong case); "missing" when no test names it.',
    'Give one row per criterion with a note of at most 300 characters and the ref path:line of the test.',
  ].filter(Boolean).join('\n')
}

function walkPrompt() {
  return [
    `Repository: ${args.top} at commit ${args.head}. Follow the manual test guide ${args.guide}, section "Final", step by step against the local stack that already runs.`,
    'Send requests only to the loopback address the guide names. Start no stack, stop no stack, change no file, commit nothing.',
    'For each step: "ok" when the result is the expected one, "failed" when it is not, "skipped" when you cannot do the step (say why).',
    `At most ${MAX_STEPS} rows. Each text has at most 300 characters.`,
  ].join('\n')
}

const groups = (args.groups || []).slice(0, MAX_GROUPS)
if ((args.groups || []).length > MAX_GROUPS) log(`final-verify: only the first ${MAX_GROUPS} groups run`)

const thunks = groups.map((group) => () =>
  agent(proofPrompt(group), { label: 'proof ' + group.id, phase: 'Proof', schema: PROOF, agentType: 'forge:reviewer' }))
thunks.push(() => agent(walkPrompt(), { label: 'walk the guide', phase: 'Walk', schema: WALK }))
const answers = await parallel(thunks)

let incomplete = false
const acs = []
groups.forEach((group, i) => {
  const answer = answers[i]
  if (!answer) {
    incomplete = true
    acs.push({ error: cut('no answer for group ' + group.id) })
    return
  }
  const rows = Array.isArray(answer.acs) ? answer.acs : []
  for (const id of group.acs) {
    const row = rows.find((item) => item.id === id)
    if (!row) acs.push({ id, verdict: 'missing', note: 'the reviewer gave no row for this criterion', ref: null })
    else acs.push({ id, verdict: ['proven', 'weak'].includes(row.verdict) ? row.verdict : 'missing', note: cut(row.note), ref: cut(row.ref) || null })
  }
})
if (acs.length > MAX_ACS) {
  log(`final-verify: ${acs.length - MAX_ACS} rows are dropped (limit ${MAX_ACS}); "proven" rows are dropped first`)
  incomplete = true
}
const order = (row) => (row.error ? 0 : row.verdict === 'proven' ? 2 : 1)
const kept = acs.map((row, i) => ({ row, i })).sort((a, b) => order(a.row) - order(b.row) || a.i - b.i).slice(0, MAX_ACS).map((item) => item.row)

const walked = answers[groups.length]
let walk
if (!walked) {
  incomplete = true
  walk = [{ error: 'no answer of the walk agent' }]
} else {
  walk = (Array.isArray(walked.walk) ? walked.walk : []).slice(0, MAX_STEPS).map((row) => ({
    step: cut(row.step), result: ['ok', 'failed'].includes(row.result) ? row.result : 'skipped', note: cut(row.note),
  }))
}

return { head: args.head, acs: kept, walk, incomplete }
