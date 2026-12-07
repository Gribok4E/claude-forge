export const meta = {
  name: 'design-options',
  description: 'Forge deep mode: research, challenge and judge the options of each costly design decision',
  phases: [
    { title: 'Research', detail: 'one agent per option' },
    { title: 'Challenge', detail: 'one spec checker per decision checks the option sheets against the constraints' },
    { title: 'Judge', detail: 'one agent per decision recommends an option' },
  ],
}

const MAX_DECISIONS = 3
const MAX_OPTIONS = 3
const cut = (value, max) => String(value === undefined || value === null ? '' : value).slice(0, max || 300)
const list = (value, max) => (Array.isArray(value) ? value : []).slice(0, max).map((item) => cut(item))
const SHEET = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'What this option means in this repository, at most 300 characters' },
    cost: { type: 'string', description: 'Work and undo cost, at most 300 characters' },
    risks: { type: 'array', items: { type: 'string' }, description: 'At most 5 risks, each at most 300 characters' },
  },
  required: ['summary', 'cost', 'risks'],
}
const CHALLENGE = {
  type: 'object',
  properties: {
    options: {
      type: 'array',
      items: {
        type: 'object',
        properties: { name: { type: 'string' }, violates: { type: 'array', items: { type: 'string' } } },
        required: ['name', 'violates'],
      },
    },
  },
  required: ['options'],
}
const VERDICT = {
  type: 'object',
  properties: { recommend: { type: 'string' }, why: { type: 'string', description: 'At most 300 characters' } },
  required: ['recommend', 'why'],
}

function docs() {
  return `Documents: ${args.docsRel}/spec.md, ${args.docsRel}/design.md, ${args.docsRel}/decisions.md. Repository: ${args.top}. Work read-only: Read, Grep, Glob, "git log", "git show". Change no file.`
}

function researchPrompt(decision, name) {
  return [
    docs(),
    `Decision ${decision.id}. ${decision.question}`,
    `Research only this option: "${name}". The other options are: ${decision.options.filter((other) => other !== name).join('; ') || 'none'}.`,
    `Constraints to respect: ${(decision.constraints || []).join(' ') || 'none named'}.`,
    'Find what the option needs in this code base: files to change, new parts, data changes. Give a summary, the cost with the undo cost, and at most 5 risks. Each text has at most 300 characters.',
  ].join('\n')
}

function challengePrompt(decision, sheets) {
  return [
    docs(),
    `Decision ${decision.id}. Check each option sheet against these IDs of the spec: ${(decision.constraints || []).join(' ') || 'every R-, BR- and NFR- ID the decision touches'}.`,
    'For each option name the IDs it breaks ("violates"). An empty list means: no ID is broken. Name an ID only when you can point to its text.',
    'Option sheets:',
    JSON.stringify(sheets),
  ].join('\n')
}

function judgePrompt(decision, options) {
  return [
    docs(),
    `Decision ${decision.id}. ${decision.question}`,
    'Recommend one option by its exact name. An option that breaks an ID loses against one that breaks none. Then cost, then risk. Say why in at most 300 characters.',
    'Options with their sheets and broken IDs:',
    JSON.stringify(options),
  ].join('\n')
}

async function decide(decision) {
  const names = (decision.options || []).slice(0, MAX_OPTIONS)
  let lost = false
  const sheets = await parallel(names.map((name) => () =>
    agent(researchPrompt(decision, name), { label: `${decision.id} ${cut(name, 30)}`, phase: 'Research', schema: SHEET })))
  const options = names.map((name, i) => {
    const sheet = sheets[i]
    if (!sheet) {
      lost = true
      return { name: cut(name), summary: '', cost: '', risks: ['no research answer for this option'], violates: [] }
    }
    return { name: cut(name), summary: cut(sheet.summary), cost: cut(sheet.cost), risks: list(sheet.risks, 5), violates: [] }
  })
  const challenge = await agent(challengePrompt(decision, options), {
    label: `${decision.id} challenge`, phase: 'Challenge', schema: CHALLENGE, agentType: 'forge:spec-checker',
  })
  if (!challenge) lost = true
  for (const row of (challenge && challenge.options) || []) {
    const option = options.find((item) => item.name === cut(row.name))
    if (option) option.violates = list(row.violates, 12)
  }
  const verdict = await agent(judgePrompt(decision, options), { label: `${decision.id} judge`, phase: 'Judge', schema: VERDICT })
  if (!verdict) lost = true
  return {
    lost,
    row: { id: decision.id, options, recommend: cut(verdict ? verdict.recommend : ''), why: cut(verdict ? verdict.why : 'no verdict: the judge agent failed') },
  }
}

const wanted = (args.decisions || []).slice(0, MAX_DECISIONS)
if ((args.decisions || []).length > MAX_DECISIONS) log(`design-options: only the first ${MAX_DECISIONS} decisions run`)
const done = await parallel(wanted.map((decision) => () => decide(decision)))

let incomplete = false
const decisions = wanted.map((decision, i) => {
  if (!done[i]) {
    incomplete = true
    return { error: cut('no result for decision ' + decision.id) }
  }
  if (done[i].lost) incomplete = true
  return done[i].row
})

return { decisions, incomplete }
