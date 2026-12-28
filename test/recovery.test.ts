/**
 * The recovery recipe of `site/docs/recovery.md`, run against a real kill.
 *
 * The latch is permanent for one database object, so a host recovers by closing the Harness and opening storage and
 * Harness again. `supervise` below is the recipe's own code; keep the two the same.
 */
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createRegistry, Harness } from '@earendil-works/pi-durable'
import { afterAll, describe, expect, it } from 'vitest'

import { postgresStorage } from '../src/pi-durable.js'
import type { PostgresStorageOptions } from '../src/pi-durable.js'
import { databaseUrl, dropSchema, noModels, rawQuery, uniqueSchema } from './helpers.js'

const schema = uniqueSchema('recover')

afterAll(async () => {
  await dropSchema(schema)
})

const harnessOptions = { registry: createRegistry(), models: noModels }

async function openHarness(storageOptions: PostgresStorageOptions): Promise<Harness> {
  let onLost = (): void => undefined
  const storage = await postgresStorage({ ...storageOptions, onConnectionLost: () => onLost() }, context)
  const harness = await Harness.open(storage, harnessOptions, context)
  // Without this an idle Harness would find out with its next request.
  onLost = () => void harness.close(context).catch(() => undefined)
  return harness
}

function supervise(storageOptions: PostgresStorageOptions, onOpen: (harness: Harness) => void) {
  let current: Harness | undefined
  let stopping = false
  const run = async (): Promise<void> => {
    let delay = 250
    while (!stopping) {
      try {
        current = await openHarness(storageOptions)
      } catch (error) {
        console.error('could not open the harness, trying again', error)
        await new Promise((resolve) => setTimeout(resolve, delay))
        delay = Math.min(delay * 2, 10_000)
        continue
      }
      delay = 250
      // `stop` may have come while this was opening.
      if (stopping) void current.close(context).catch(() => undefined)
      else onOpen(current)
      // Settles once the Harness has let go of its storage, whether it failed or was closed.
      await current.closed
    }
  }
  const running = run()
  return {
    stop: async (): Promise<void> => {
      stopping = true
      await current?.close(context).catch(() => undefined)
      await running
    },
  }
}

describe('recovery', () => {
  it('opens storage and Harness again after a lost connection, with everything that was committed', async () => {
    const opened: Harness[] = []
    let onOpened = (): void => undefined
    const nextOpen = async (): Promise<Harness> => {
      await new Promise<void>((resolve) => (onOpened = resolve))
      return opened.at(-1) as Harness
    }
    const first = nextOpen()
    const supervisor = supervise(
      { connection: databaseUrl(), schema, owner: 'app', waitForOwnerMs: 10_000 },
      (harness) => {
        opened.push(harness)
        onOpened()
      },
    )
    try {
      let harness = await first
      const root = await harness.root(context)
      const added: number[] = []
      // Twice: a recipe that only survives its first failure is no recipe.
      for (let round = 0; round < 2; round += 1) {
        added.push((await harness.createConversation({ ownership: { kind: 'ownerless' } }, context)).id)
        const again = nextOpen()
        const killed = await rawQuery<{ killed: boolean }>(
          `SELECT pg_terminate_backend(pid) AS killed FROM pg_locks
           WHERE locktype = 'advisory' AND granted AND objsubid = 1
             AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`,
          [`chord-postgres-owner:${schema}`],
        )
        expect(killed).toEqual([{ killed: true }])
        const reopened = await again
        expect(reopened).not.toBe(harness)
        harness = reopened
        expect((await harness.root(context)).id).toBe(root.id)
        for (const id of added) expect((await harness.conversation(id as never, context))?.id).toBe(id)
      }
      expect(new Set(added).size).toBe(2)
    } finally {
      await supervisor.stop()
    }
    expect(opened).toHaveLength(3)
  })
})
