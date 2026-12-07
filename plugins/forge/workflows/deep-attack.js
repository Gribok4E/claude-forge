export const meta = {
  name: 'deep-attack',
  description: 'Forge deep mode: one attacker per actor, then one verifier per finding',
  phases: [
    { title: 'Attack', detail: 'one attacker per actor' },
    { title: 'Verify', detail: 'one reviewer per finding tries to refute it' },
  ],
}

const MAX_ACTORS = 4
const MAX_VERIFY = 12
const MAX_FINDINGS = 30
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
          ab: { type: 'string', description: 'The AB- ID of the abuse row, or the abuse category when no row fits' },
          title: { type: 'string', description: 'At most 300 characters' },
          steps: { type: 'array', items: { type: 'string' }, description: 'At most 8 steps, each at most 300 characters' },
          test: { type: 'string', description: 'Path of the failing test you wrote, or an empty text' },
          severity: { type: 'string', enum: ['blocker', 'major', 'minor'] },
        },
        required: ['ab', 'title', 'steps', 'severity'],
      },
    },
  },
  required: ['findings'],
}
const VERDICT = {
  type: 'object',
  properties: { verdict: { type: 'string', enum: ['confirmed', 'refuted'] }, note: { type: 'string' } },
  required: ['verdict', 'note'],
}

const final = args.mode === 'final'

function scopeLines(actor) {
  if (!final) {
    return [
      `Mode ${args.mode}: read only. Read ${args.docsRel}/spec.md${args.mode === 'design' ? ` and ${args.docsRel}/design.md` : ''} and the code they name. Change no file. Send no request. Run nothing.`,
    ]
  }
  return [
    `Mode final: the local stack runs. Send requests only to ${args.baseUrl || 'the loopback address that the launcher of the repository printed'}. Never to any other host.`,
    `You may write failing tests only under "${args.attackDir}", and every file name starts with "${actor.id}-". Change no other file. Commit nothing.`,
    'Read the code with Read, Grep and "git show".',
  ]
}

function attackPrompt(actor) {
  return [
    `Repository: ${args.top}. You play the actor "${actor.name}" (${actor.id}). Goal: ${actor.goal}`,
    ...scopeLines(actor),
    `Abuse rows of the spec to try first: ${(args.abuse || []).join(' ') || 'none named: use the abuse categories you know'}.`,
    'Report only what this actor can really do. Each finding: the AB- ID or category, a title, at most 8 steps to repeat it, the severity. Each text has at most 300 characters. At most 8 findings; the worst first.',
  ].join('\n')
}

function verifyPrompt(finding) {
  return [
    `Repository: ${args.top}. An attacker reported the finding below. Try to refute it. Work read-only: Read, Grep, "git show". Send no request and run nothing.`,
    `Finding (${finding.severity}) of actor ${finding.actor}, ${finding.ab}: ${finding.title}`,
    `Steps: ${finding.steps.join(' | ')}`,
    finding.test ? `Test file: ${finding.test}` : '',
    `The agreed rules are in ${args.docsRel}/spec.md.`,
    'Answer "refuted" only when the code or the spec shows that the steps cannot work or that the result is allowed. Otherwise "confirmed". Give the reason in at most 300 characters.',
  ].filter(Boolean).join('\n')
}

function dedupe(found) {
  const kept = []
  for (const finding of found) {
    const key = (finding.ab + '|' + finding.title).toLowerCase()
    const twin = kept.find((other) => (other.ab + '|' + other.title).toLowerCase() === key)
    if (!twin) kept.push(finding)
    else if (RANK[finding.severity] < RANK[twin.severity]) kept[kept.indexOf(twin)] = finding
  }
  return kept
}

function testPath(actor, value) {
  const test = cut(value)
  if (!final || test === '') return null
  const name = test.split('/').pop()
  return test.startsWith(args.attackDir + '/') && name.startsWith(actor.id + '-') ? test : null
}

const actors = (args.actors || []).slice(0, MAX_ACTORS)
if ((args.actors || []).length > MAX_ACTORS) log(`attack: only the first ${MAX_ACTORS} actors run`)

const answers = await parallel(actors.map((actor) => () =>
  agent(attackPrompt(actor), { label: 'attack ' + actor.name, phase: 'Attack', schema: FINDINGS, agentType: 'forge:attacker' })))

let incomplete = false
const errors = []
const found = []
actors.forEach((actor, i) => {
  if (!answers[i]) {
    incomplete = true
    errors.push({ error: cut('no answer of the attacker for actor ' + actor.id) })
    return
  }
  for (const item of answers[i].findings || []) {
    found.push({
      actor: actor.id,
      ab: cut(item.ab, 40) || 'none',
      title: cut(item.title),
      steps: (Array.isArray(item.steps) ? item.steps : []).slice(0, 8).map((step) => cut(step)),
      test: testPath(actor, item.test),
      severity: RANK[item.severity] === undefined ? 'minor' : item.severity,
      verdict: 'unverified',
    })
  }
})

const room = MAX_FINDINGS - errors.length
const sorted = dedupe(found).sort((a, b) => RANK[a.severity] - RANK[b.severity])
if (sorted.length > room) log(`attack: ${sorted.length - room} findings of the lowest severity are dropped (limit ${MAX_FINDINGS})`)
const findings = sorted.slice(0, room)
if (findings.length > MAX_VERIFY) log(`attack: ${findings.length - MAX_VERIFY} findings stay unverified (limit ${MAX_VERIFY})`)

const checked = findings.slice(0, MAX_VERIFY)
const verdicts = await parallel(checked.map((finding) => () =>
  agent(verifyPrompt(finding), { label: `verify ${finding.actor} ${cut(finding.ab, 20)}`, phase: 'Verify', schema: VERDICT, agentType: 'forge:reviewer' })))
checked.forEach((finding, i) => {
  if (!verdicts[i]) {
    incomplete = true
    return
  }
  finding.verdict = verdicts[i].verdict === 'refuted' ? 'refuted' : 'confirmed'
})

return { mode: args.mode, findings: findings.concat(errors), incomplete }
