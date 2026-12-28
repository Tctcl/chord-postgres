/**
 * Runs operations in call order.
 *
 * chord's `SqliteDatabase` contract (`sqlite/database.d.ts`) says an adapter *must* queue unrelated operations and
 * other transactions until a transaction finishes, because the store hands raw reads out without a transaction and
 * advances its in-memory `lastSeq` only after `COMMIT`. SQLite serialises everything on one connection; a Postgres
 * adapter has to do it itself. A transaction takes the queue for its whole callback, which is the same
 * mechanism chord's Cloudflare adapter uses (`sqlite/cloudflare.ts`).
 */
export class SerialQueue {
  #tail: Promise<unknown> = Promise.resolve()

  /** Runs `operation` after everything queued before it, and queues everything after it behind it. */
  run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation)
    this.#tail = result.catch(() => undefined)
    return result
  }
}
