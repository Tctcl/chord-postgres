/**
 * The errors this package adds to the ones Postgres and chord raise.
 *
 * Every one of them is a failure the caller must not retry inside the same database object: a lost connection latches
 * (see `database.ts`), and an unsupported statement is a bug in the translation that retrying cannot fix.
 */

/**
 * The connection to Postgres was lost, and this database object will not use another one.
 *
 * Failing closed is deliberate. A commit whose connection died may or may not have committed; the store's in-memory
 * id allocator only learns the new `next_id` from a reply that never arrived, so continuing on a fresh connection
 * could hand out an id the lost transaction already used. The parent error is kept as `cause`.
 */
export class ConnectionLostError extends Error {
  constructor(schema: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    super(`chord-postgres: the connection to the "${schema}" schema was lost and will not be replaced (${detail})`, {
      cause,
    })
    this.name = 'ConnectionLostError'
  }
}

/**
 * Another store has this schema open for writing.
 *
 * chord's store has one writer: it keeps its last seq and its id allocator in memory, and a second store would hand out
 * the same ids. Close the other store, wait for it with `waitForOwnerMs`, or open this one with `readOnly`.
 */
export class StoreInUseError extends Error {
  readonly schema: string

  constructor(schema: string) {
    super(
      `chord-postgres: another store has the "${schema}" schema open; only one may write to it at a time (close it, wait with \`waitForOwnerMs\`, or open with \`readOnly\`)`,
    )
    this.name = 'StoreInUseError'
    this.schema = schema
  }
}

/** The database object was closed, or a transaction handle used after its callback settled. */
export class ClosedError extends Error {
  constructor(message: string) {
    super(`chord-postgres: ${message}`)
    this.name = 'ClosedError'
  }
}

/**
 * The database holds a store written by a newer version of this adapter.
 *
 * Refusing is the point: a newer store may have a column an older adapter would silently drop on the next write.
 */
export class SchemaTooNewError extends Error {
  readonly found: number
  readonly supported: number

  constructor(found: number, supported: number) {
    super(
      `chord-postgres: the database holds adapter schema version ${String(found)}, newer than this version supports (${String(supported)}); upgrade chord-postgres`,
    )
    this.name = 'SchemaTooNewError'
    this.found = found
    this.supported = supported
  }
}
