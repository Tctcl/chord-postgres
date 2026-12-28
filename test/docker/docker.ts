/** Throwaway containers for the suites that need a network they can cut. Everything here is removed by `cleanUp`. */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

import { Client } from 'pg'

const exec = promisify(execFile)
const network = `chord-postgres-${randomBytes(4).toString('hex')}`
const containers: string[] = []

export async function docker(...args: string[]): Promise<string> {
  return (await exec('docker', args)).stdout.trim()
}

/**
 * Starts a container that publishes `port` on a free local port, then attaches it to the private network the containers
 * talk over. Published ports use Docker's default network, so they keep working when the private one is cut.
 */
async function start(name: string, port: number, options: string[], image: string, command: string[] = []) {
  const container = `${network}-${name}`
  containers.push(container)
  await docker('create', '--name', container, '-p', `127.0.0.1::${port}`, ...options, image, ...command)
  await docker('network', 'connect', '--alias', name, network, container)
  await docker('start', container)
  const address = (await docker('port', container, `${port}/tcp`)).split('\n')[0]
  const url = `postgres://test:test@${address}/chord_test`
  await answering(url)
  return { container, url }
}

async function answering(connectionString: string): Promise<void> {
  const deadline = Date.now() + 60_000
  for (;;) {
    const client = new Client({ connectionString, connectionTimeoutMillis: 2_000 })
    client.on('error', () => undefined)
    try {
      await client.connect()
      await client.query('SELECT 1')
      return
    } catch (error) {
      if (Date.now() > deadline) throw error
      await sleep(250)
    } finally {
      await client.end().catch(() => undefined)
    }
  }
}

/** Starts Postgres and returns the URL that reaches it directly. */
export async function startPostgres(): Promise<string> {
  await docker('network', 'create', network)
  const env = ['-e', 'POSTGRES_USER=test', '-e', 'POSTGRES_PASSWORD=test', '-e', 'POSTGRES_DB=chord_test']
  return (await start('postgres', 5432, env, 'postgres:18-alpine')).url
}

/**
 * A machine of its own between the store and Postgres. After `cut` it is gone from Postgres' network without a goodbye:
 * no FIN, no RST, no answer to a keepalive, which is what Postgres sees when a host loses power.
 */
export async function startHost(name: string): Promise<{ url: string; cut: () => Promise<void> }> {
  const relay = ['TCP-LISTEN:5432,fork,reuseaddr', 'TCP:postgres:5432']
  const { container, url } = await start(name, 5432, [], 'alpine/socat:1.8.0.3', relay)
  return { url, cut: async () => void (await docker('network', 'disconnect', '--force', network, container)) }
}

/** PgBouncer in transaction mode in front of the Postgres above. */
export async function startTransactionPooler(): Promise<string> {
  const env = {
    DB_HOST: 'postgres',
    DB_USER: 'test',
    DB_PASSWORD: 'test',
    DB_NAME: 'chord_test',
    AUTH_TYPE: 'scram-sha-256',
    POOL_MODE: 'transaction',
  }
  const options = Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`])
  return (await start('pgbouncer', 5432, options, 'edoburu/pgbouncer:v1.26.2-p0')).url
}

export async function cleanUp(): Promise<void> {
  if (containers.length > 0) await docker('rm', '--force', '--volumes', ...containers)
  await docker('network', 'rm', network)
}
