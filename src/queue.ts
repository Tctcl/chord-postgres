/**
 * Runs operations in call order.
 *
 * chord's `SqliteDatabase` contract (`sqlite/database.d.ts`) says an adapter *must* queue unrelated operations and
 * other transactions until a transaction finishes, because the store hands raw reads out without a transaction and
 * advances its in-memory `lastSeq` only after `COMMIT`. SQLite serialises everything on one connection; a Postgres
 * adapter has to do it itself. A transaction takes the queue for its whole callback (`hold`), which is the same
 * mechanism chord's Cloudflare adapter uses (`sqlite/cloudflare.ts`).
 */
export class SerialQueue {
  #tail: Promise<void> = Promise.resolve()
  #pending = 0

  /** Runs `operation` now when the queue is idle, else after everything queued before it. */
  run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#pending > 0) return this.#enqueue(operation)
    try {
      return Promise.resolve(operation())
    } catch (error) {
      return Promise.reject(error)
    }
  }

  /** Runs `operation` after everything queued before it, and queues everything after it behind it. */
  hold<T>(operation: () => Promise<T>): Promise<T> {
    return this.#enqueue(operation)
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    this.#pending += 1
    const result = this.#tail.then(operation).finally(() => {
      this.#pending -= 1
    })
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}
