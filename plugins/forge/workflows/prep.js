export const meta = {
  name: 'prep',
  description: 'Forge deep mode: read-only preparation notes behind a proposed gate',
  phases: [{ title: 'Read', detail: 'one scout per topic, in parallel' }],
}

const MAX_TOPICS = 6
const MAX_REFS = 12
const cut = (value, max) => String(value === undefined || value === null ? '' : value).slice(0, max || 300)
const NOTE = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'The answer in at most 300 characters' },
    refs: { type: 'array', items: { type: 'string' }, description: 'file:line places that prove the answer, at most 12' },
  },
  required: ['summary', 'refs'],
}

function promptOf(topic) {
  return [
    `Repository: ${args.top}. Work read-only: use Read, Grep, Glob and "git log", "git show". Change no file and run no build, no test.`,
    `Question: ${topic.question}`,
    `Look under: ${(topic.paths || ['.']).join(', ')}`,
    `The feature documents are in ${args.docsRel}/ (read them for IDs only; do not judge them).`,
    'Answer with a summary of at most 300 characters and with at most 12 refs in the form path:line. Name only what you have read.',
  ].join('\n')
}

phase('Read')
const topics = (args.topics || []).slice(0, MAX_TOPICS)
if ((args.topics || []).length > MAX_TOPICS) log(`prep: only the first ${MAX_TOPICS} topics run`)
const answers = await parallel(topics.map((topic) => () =>
  agent(promptOf(topic), { label: 'prep ' + topic.id, phase: 'Read', schema: NOTE, agentType: 'forge:scout' })))

let incomplete = false
const notes = topics.map((topic, i) => {
  const answer = answers[i]
  if (!answer) {
    incomplete = true
    return { error: cut('no answer for topic ' + topic.id) }
  }
  return { id: topic.id, summary: cut(answer.summary), refs: (answer.refs || []).slice(0, MAX_REFS).map((ref) => cut(ref)) }
})

return { gate: args.gate, inputs: args.inputs || {}, notes, incomplete }
