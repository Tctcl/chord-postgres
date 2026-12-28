#!/usr/bin/env node
/**
 * The package smoke test: `pnpm pack`, install the tarball into an empty project, commit an entry through pi-durable on
 * Postgres, open a `Harness` on it, and run `examples/pi-durable` twice.
 *
 * What it proves is the *published artefact*: `exports`, the `dist/` paths, the peer dependencies as a consumer resolves
 * them, and a real commit through `StoreStorage` → chord's store → this adapter → Postgres. Everything the unit tests
 * cannot see — a `.d.ts` that does not resolve, a subpath missing from `files`, a dependency that exists only in the dev
 * tree — fails here.
 *
 * The scratch project lives outside this repository so the consumer's install is not part of this repository's workspace,
 * and so no parent `package.json` reaches it.
 *
 * Runs from CI's `gates` workflow with `DATABASE_URL` set, and locally against the same disposable database. Every run
 * uses fresh Postgres schemas and leaves them behind for inspection; the example gets a database of its own, dropped at
 * the end, because it uses the default schema like a real app.
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const example = join(root, 'examples', 'pi-durable')
const scratch = mkdtempSync(join(tmpdir(), 'chord-postgres-smoke-'))
const connection = process.env.DATABASE_URL
if (connection === undefined || connection === '') {
  console.error('smoke: DATABASE_URL is not set; the smoke test needs a Postgres server')
  process.exit(1)
}
const stamp = Date.now().toString(36)
const schema = `smoke_${stamp}`
const rootSchema = `smoke_root_${stamp}`
/**
 * On Windows npm is a `.cmd` shim, which Node refuses to spawn without a shell; every argument here is a constant, so the
 * shell adds no injection surface. Node itself is spawned directly on both platforms.
 */
const shell = process.platform === 'win32'

/** Runs `command` in `cwd`, inheriting the output. */
function run(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: 'inherit', env: process.env, shell })
}

const npm = 'npm'

console.log('smoke: packing chord-postgres')
run(npm, ['pack', '--silent', '--pack-destination', scratch], root)
// The tarball's name, taken from the file npm wrote rather than from its output.
const packed = readdirSync(scratch).filter((name) => name.endsWith('.tgz'))
if (packed.length !== 1) throw new Error(`expected one tarball in ${scratch}, found ${packed.join(', ')}`)
const tarball = join(scratch, packed[0])
console.log(`smoke: ${packed[0]}`)

writeFileSync(
  join(scratch, 'package.json'),
  `${JSON.stringify(
    {
      name: 'chord-postgres-smoke',
      private: true,
      type: 'module',
      dependencies: {
        // What the example installs, with this build in place of the published package.
        ...JSON.parse(readFileSync(join(example, 'package.json'), 'utf8')).dependencies,
        'chord-postgres': `file:${basename(tarball)}`,
      },
    },
    null,
    2,
  )}\n`,
)

writeFileSync(
  join(scratch, 'smoke.mjs'),
  `// Committed by \`scripts/package-smoke.mjs\`, which substitutes the connection string and the schema names.
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createModels } from '@earendil-works/pi-ai/models'
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable'
import { commitWrites } from '@earendil-works/pi-durable/testing'
import { postgresStorage } from 'chord-postgres/pi-durable'
import { postgresDatabase } from 'chord-postgres'

const context = BACKGROUND_CONTEXT
const connection = ${JSON.stringify(connection)}

// The root entry on its own: a consumer may want chord's database without pi-durable.
const database = await postgresDatabase({ connection, schema: ${JSON.stringify(rootSchema)} })
const answer = await database.get('SELECT 1 AS one')
await database.close()
if (answer?.one !== 1) throw new Error('the root entry did not answer a statement')
console.log('smoke: postgresDatabase answered a statement')

const storage = await postgresStorage({ connection, schema: ${JSON.stringify(schema)}, owner: 'smoke' }, context)
// One conversation, then one entry, committed through pi-durable's own Storage contract.
await commitWrites(storage, [{ type: 'conversation', value: { id: ROOT_CONVERSATION_ID } }], context)
const result = await commitWrites(
  storage,
  [{ type: 'entry', value: { id: 10, conversationId: ROOT_CONVERSATION_ID, kind: 'message', text: 'hello' } }],
  context,
)
if (result.stored < 1) throw new Error('the entry was not stored')
const stored = await storage.entry(10, context)
if (stored === undefined) throw new Error('the entry did not read back')
console.log('smoke: committed and read back one entry at seq', stored.commitSeq)

// A Harness needs an application-owned registry and a model catalog; the built-ins are enough to open and close one,
// and nothing here makes a model request.
const harness = await Harness.open(storage, { registry: createRegistry(), models: createModels() }, context)
await harness.close(context)
console.log('smoke: a Durable Harness opened on it and closed')
`,
)

console.log(`smoke: installing the tarball into ${scratch}`)
run(npm, ['install', '--no-audit', '--no-fund', '--loglevel', 'error'], scratch)

console.log('smoke: running pi-durable on Postgres through the tarball')
run(process.execPath, ['smoke.mjs'], scratch)

console.log('smoke: running examples/pi-durable twice')
copyFileSync(join(example, 'chat.ts'), join(scratch, 'chat.ts'))
// Types as a consumer sees them, which is also what shows a declaration the package forgot to ship.
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc')
const flags = ['--noEmit', '--strict', '--skipLibCheck', '--module', 'nodenext', '--target', 'es2023', '--types', 'node']
run(process.execPath, [tsc, ...flags, 'chat.ts'], scratch)

const database = `smoke_${stamp}`
const { Client } = createRequire(join(scratch, 'package.json'))('pg')
const admin = new Client({ connectionString: connection })
await admin.connect()
await admin.query(`CREATE DATABASE "${database}"`)
try {
  const url = new URL(connection)
  url.pathname = `/${database}`
  const env = { ...process.env, DATABASE_URL: url.href, OPENAI_API_KEY: '' }
  const chat = (message) =>
    execFileSync(process.execPath, ['chat.ts', message], { cwd: scratch, env, encoding: 'utf8', timeout: 60_000 })
  chat('first message')
  const transcript = chat('second message')
  for (const expected of ['you    first message', 'This is turn 1', 'you    second message', 'This is turn 2']) {
    if (!transcript.includes(expected)) throw new Error(`the example did not print "${expected}":\n${transcript}`)
  }
} finally {
  await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`)
  await admin.end()
}
console.log('smoke: the example kept its conversation across two processes')

console.log(`smoke: passed (schemas ${schema}, ${rootSchema})`)
