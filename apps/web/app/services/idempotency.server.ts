import { and, apiIdempotency, db, eq, isNull, lt, sql } from "@klipstack/db"

/**
 * The `Idempotency-Key` store of the API (router.server.ts): a write sent again with the same key
 * answers what the first one answered, and changes nothing more. Phones send their changes made
 * offline with one, so a change whose answer was lost on the way back is never made twice.
 */

/** What a key says about a request. */
export type Claim =
	/** First time: run it, then `finish` (a success) or `release` (anything else). */
	| { kind: "fresh" }
	/** Done before: answer this. */
	| { kind: "replay"; status: number; body: string | null }
	/** The same key, sent with another request. */
	| { kind: "mismatch" }
	/** The same request, still running. */
	| { kind: "busy" }

export interface IdempotencyStore {
	claim(userId: string, key: string, requestHash: string): Promise<Claim>
	finish(userId: string, key: string, status: number, body: string | null): Promise<void>
	release(userId: string, key: string): Promise<void>
}

/** A claim older than this was left by a server that stopped mid-request: it may be taken over. */
const STALE_CLAIM = "2 minutes"

const ofKey = (userId: string, key: string) =>
	and(eq(apiIdempotency.userId, userId), eq(apiIdempotency.key, key))

export const idempotencyStore: IdempotencyStore = {
	async claim(userId, key, hash) {
		const inserted = await db
			.insert(apiIdempotency)
			.values({ userId, key, requestHash: hash })
			.onConflictDoNothing()
			.returning({ key: apiIdempotency.key })
		if (inserted.length > 0) return { kind: "fresh" }
		const [row] = await db.select().from(apiIdempotency).where(ofKey(userId, key)).limit(1)
		// Released (or purged) between the two statements: ask again.
		if (!row) return idempotencyStore.claim(userId, key, hash)
		if (row.requestHash !== hash) return { kind: "mismatch" }
		if (row.status !== null) return { kind: "replay", status: row.status, body: row.body }
		const taken = await db
			.update(apiIdempotency)
			.set({ createdAt: sql`now()` })
			.where(
				and(
					ofKey(userId, key),
					isNull(apiIdempotency.status),
					lt(apiIdempotency.createdAt, sql`now() - ${STALE_CLAIM}::interval`),
				),
			)
			.returning({ key: apiIdempotency.key })
		return taken.length > 0 ? { kind: "fresh" } : { kind: "busy" }
	},
	async finish(userId, key, status, body) {
		await db.update(apiIdempotency).set({ status, body }).where(ofKey(userId, key))
	},
	async release(userId, key) {
		await db.delete(apiIdempotency).where(and(ofKey(userId, key), isNull(apiIdempotency.status)))
	},
}
