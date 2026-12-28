/**
 * One conversation that lives in Postgres: `npm start "your message"` adds a turn to it and prints all of it.
 *
 * The answers come from pi-ai's scripted provider, so this needs no API key. With OPENAI_API_KEY set it asks a real
 * model instead.
 */
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import type { FauxResponseFactory } from '@earendil-works/pi-ai/providers/faux'
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai'
import { createRegistry, Harness } from '@earendil-works/pi-durable'
import { postgresStorage } from 'chord-postgres/pi-durable'

const connection = process.env.DATABASE_URL ?? 'postgres://demo:demo@127.0.0.1:55433/demo'
const message = process.argv.slice(2).join(' ') || 'Hello!'

const models = createModels()
let model = { provider: 'openai', modelId: 'gpt-6-sol' }
if (process.env.OPENAI_API_KEY) {
  models.setProvider(openaiProvider())
} else {
  // Slow on purpose: long enough to press Ctrl+C in the middle of an answer.
  const faux = fauxProvider({ tokensPerSecond: 15 })
  const answer: FauxResponseFactory = ({ messages }) => {
    faux.appendResponses([answer])
    const turns = messages.filter(({ role }) => role === 'user').length
    return fauxAssistantMessage(
      `This is turn ${turns} of our conversation. Every turn before it was read back from Postgres, and so will this one be, even if you stop me before I have finished this rather long sentence.`,
    )
  }
  faux.setResponses([answer])
  models.setProvider(faux.provider)
  model = { provider: faux.provider.id, modelId: faux.getModel().id }
}

// The one line that puts pi-durable on Postgres. `waitForOwnerMs` covers a previous run that is still shutting down.
const storage = await postgresStorage({ connection, owner: 'example', waitForOwnerMs: 5_000 }, context)
const harness = await Harness.open(storage, { models, registry: createRegistry() }, context)

const root = await harness.root(context, { agent: { model } })
// A run that was stopped in the middle continues here.
harness.resume()
await root.waitForIdle(context)

const submission = await root.submit({ type: 'input', content: message }, context)
await submission.wait(context)

const { items } = await root.entries({ order: 'ascending' }, 1_000, undefined, context)
for (const { model: messages = [] } of items) {
  for (const { role, content } of messages) {
    if (role !== 'user' && role !== 'assistant') continue
    const text =
      typeof content === 'string' ? content : content.map((block) => (block.type === 'text' ? block.text : '')).join('')
    console.log(`${role === 'user' ? 'you  ' : 'agent'}  ${text}`)
  }
}

await harness.close(context)
