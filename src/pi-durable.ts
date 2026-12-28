/**
 * `chord-postgres/pi-durable`: pi-durable's `Storage` on Postgres, in one call.
 *
 * pi-durable already ships exactly this shape for SQLite — `StoreStorage`, its `Storage` over a chord store — so the
 * only thing missing was a chord backend on Postgres. This module opens the store, claims the owner's tables in it and
 * hands back a `Storage`:
 *
 * ```ts
 * import { Harness } from '@earendil-works/pi-durable'
 * import { postgresStorage } from 'chord-postgres/pi-durable'
 *
 * const storage = await postgresStorage({ connection: process.env.DATABASE_URL, owner: 'demo' }, context)
 * const harness = await Harness.open(storage, options, context)
 * ```
 *
 * One difference from SQLite is deliberate. `StoreStorage.close` leaves the store open, because the store is the app's;
 * here this call opened the store for the storage alone, so the storage's `close` closes it too — and with it the connection.
 * A host that wants several ownered storages on one store opens the store itself and calls
 * `StoreStorage.open(store, owner, context)`.
 */
import type { Context } from '@earendil-works/chord/context'
import type { Storage } from '@earendil-works/pi-durable'
import { StoreStorage as ChordStoreStorage } from '@earendil-works/pi-durable/storage/store'
import type {
  CommitResult,
  ConversationId,
  ConversationQuery,
  ConversationRecord,
  Cursor,
  DocumentAddress,
  DocumentId,
  DocumentPoint,
  DocumentQuery,
  DocumentRecord,
  EntryId,
  EntryQuery,
  EntryRecord,
  Id,
  Page,
  Seq,
  StorageWrite,
  StoredDocument,
  SubmissionId,
  SubmissionQuery,
  SubmissionRecord,
  TaskId,
  TaskQuery,
} from '@earendil-works/pi-durable'

import type { PostgresStore, PostgresStoreOptions } from './index.js'
import { openPostgresStore } from './index.js'

/** One entry and the sequence of the commit that stored it. */
type StoredEntry = { readonly entry: EntryRecord; readonly commitSeq: Seq }
/** pi-durable's `StoreStorage`, named through its factory so this package follows the interface it ships. */
type StoreStorage = Awaited<ReturnType<typeof ChordStoreStorage.open>>
/** A task record, as pi-durable's own `Storage` declares it. */
type StoredTask = NonNullable<Awaited<ReturnType<Storage['task']>>>

/** What {@link postgresStorage} takes: the store's options and the owner name pi-durable's tables live under. */
export interface PostgresStorageOptions extends PostgresStoreOptions {
  /**
   * The owner name pi-durable's tables live under, as `"<owner>:<table>"`. pi-durable's own rule for it is
   * `[a-z0-9@/._~-]+`. The longest name pi-durable declares is `<owner>:entries:conversation`, so an owner of more than
   * 38 characters exceeds Postgres' 63-byte identifier limit and is refused when the tables are declared.
   */
  readonly owner: string
}

/**
 * A pi-durable `Storage` that also exposes the chord store it runs on, for a host that wants chord's tables beside
 * pi-durable's records.
 */
export interface PostgresStorage extends Storage {
  /** The chord store the records live in. Closing the storage closes it. */
  readonly store: PostgresStore
}

/**
 * pi-durable's `Storage` over the `Storage` it wraps, with a `close` that also closes the store this call opened.
 *
 * The delegation is written out rather than proxied: pi-durable's `Storage` gained a breaking change in a patch release
 * once already, and a wrapper that fails to compile is the cheapest possible warning that it moved again.
 */
class StoreStorageStorage implements PostgresStorage {
  readonly #storage: StoreStorage
  readonly store: PostgresStore

  constructor(storage: StoreStorage, store: PostgresStore) {
    this.#storage = storage
    this.store = store
  }

  commit(
    batches: readonly (readonly StorageWrite[])[],
    receive: (index: number, seq: Seq) => void,
    context: Context,
  ): Promise<CommitResult> {
    return this.#storage.commit(batches, receive, context)
  }

  publishing(publish: () => void, context: Context): void {
    this.#storage.publishing(publish, context)
  }

  mintId<I extends Id<string>>(): Promise<I> {
    return this.#storage.mintId<I>()
  }

  conversation(id: ConversationId, context: Context): Promise<ConversationRecord | undefined> {
    return this.#storage.conversation(id, context)
  }

  scanConversations(
    query: ConversationQuery,
    limit: number,
    cursor: Cursor | undefined,
    context: Context,
  ): Promise<Page<ConversationRecord, Cursor>> {
    return this.#storage.scanConversations(query, limit, cursor, context)
  }

  entry(first: EntryId | ConversationId, second: EntryId | Context, third?: Context): Promise<StoredEntry | undefined> {
    // pi-durable's `Storage` declares two call shapes; `StoreStorage` dispatches them by arity itself, and so does this.
    return third === undefined
      ? this.#storage.entry(first as EntryId, second as Context)
      : this.#storage.entry(first as ConversationId, second as EntryId, third)
  }

  findLatestHeadMarker(
    conversationId: ConversationId,
    atOrBeforeEntryId: EntryId | undefined,
    context: Context,
  ): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
    return this.#storage.findLatestHeadMarker(conversationId, atOrBeforeEntryId, context)
  }

  scanEntries(
    query: EntryQuery,
    limit: number,
    cursor: Cursor | undefined,
    context: Context,
  ): Promise<Page<EntryRecord, Cursor>> {
    return this.#storage.scanEntries(query, limit, cursor, context)
  }

  task(id: TaskId, context: Context): Promise<StoredTask | undefined> {
    return this.#storage.task(id, context)
  }

  scanTasks(
    query: TaskQuery,
    limit: number,
    cursor: Cursor | undefined,
    context: Context,
  ): Promise<Page<StoredTask, Cursor>> {
    return this.#storage.scanTasks(query, limit, cursor, context)
  }

  submission(id: SubmissionId, context: Context): Promise<SubmissionRecord | undefined> {
    return this.#storage.submission(id, context)
  }

  scanSubmissions(
    query: SubmissionQuery,
    limit: number,
    cursor: Cursor | undefined,
    context: Context,
  ): Promise<Page<SubmissionRecord, Cursor>> {
    return this.#storage.scanSubmissions(query, limit, cursor, context)
  }

  submissionByRequest(
    conversationId: ConversationId,
    requestId: string,
    context: Context,
  ): Promise<SubmissionRecord | undefined> {
    return this.#storage.submissionByRequest(conversationId, requestId, context)
  }

  findDocument(
    address: DocumentAddress,
    at: DocumentPoint,
    context: Context,
  ): Promise<DocumentRecord | undefined> {
    return this.#storage.findDocument(address, at, context)
  }

  document(id: DocumentId, at: DocumentPoint, context: Context): Promise<StoredDocument | undefined> {
    return this.#storage.document(id, at, context)
  }

  scanDocuments(
    query: DocumentQuery,
    limit: number,
    cursor: Cursor | undefined,
    context: Context,
  ): Promise<Page<DocumentRecord, Cursor>> {
    return this.#storage.scanDocuments(query, limit, cursor, context)
  }

  /**
   * Releases the owner's claims and then closes the store (and the connection), which `StoreStorage` alone would leave open.
   * Both steps run even when the first throws, so a failed close never leaves the process holding a connection.
   */
  async close(context: Context): Promise<void> {
    try {
      await this.#storage.close(context)
    } finally {
      await this.store.close(context)
    }
  }
}

/**
 * Opens pi-durable's `Storage` on Postgres: a chord store in the schema, then pi-durable's `StoreStorage` over it.
 *
 * `close(context)` closes the store as well as the storage, because this call opened it.
 */
export async function postgresStorage(
  options: PostgresStorageOptions,
  context: Context,
): Promise<PostgresStorage> {
  const { owner, ...storeOptions } = options
  const store = await openPostgresStore(storeOptions, context)
  try {
    const storage = await ChordStoreStorage.open(store, owner, context)
    return new StoreStorageStorage(storage, store)
  } catch (error) {
    await store.close(context).catch(() => undefined)
    throw error
  }
}
