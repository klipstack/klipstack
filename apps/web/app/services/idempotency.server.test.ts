import { and, apiIdempotency, db, eq, sql, user as userTable } from "@klipstack/db"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { idempotencyStore as store } from "./idempotency.server"

const userId = `test-idempotency-${Date.now()}`
const other = `${userId}-other`

beforeAll(async () => {
	await db.insert(userTable).values([
		{ id: userId, name: "Keys", email: `${userId}@example.com` },
		{ id: other, name: "Other", email: `${other}@example.com` },
	])
})

afterAll(async () => {
	await db.delete(userTable).where(eq(userTable.id, userId))
	await db.delete(userTable).where(eq(userTable.id, other))
})

describe("the idempotency store", () => {
	it("claims a key once, replays what finished, and tells another request apart", async () => {
		expect(await store.claim(userId, "k1", "h")).toEqual({ kind: "fresh" })
		// The same request again while the first runs.
		expect(await store.claim(userId, "k1", "h")).toEqual({ kind: "busy" })
		await store.finish(userId, "k1", 201, '{"ok":true}')
		expect(await store.claim(userId, "k1", "h")).toEqual({
			kind: "replay",
			status: 201,
			body: '{"ok":true}',
		})
		expect(await store.claim(userId, "k1", "another")).toEqual({ kind: "mismatch" })
		// Keys are per user: another user's same key is theirs.
		expect(await store.claim(other, "k1", "another")).toEqual({ kind: "fresh" })
	})

	it("frees a released key, but never one that finished", async () => {
		await store.claim(userId, "k2", "h")
		await store.release(userId, "k2")
		expect(await store.claim(userId, "k2", "h")).toEqual({ kind: "fresh" })
		await store.finish(userId, "k2", 204, null)
		await store.release(userId, "k2")
		expect(await store.claim(userId, "k2", "h")).toEqual({
			kind: "replay",
			status: 204,
			body: null,
		})
	})

	it("takes over a claim left behind by a server that stopped mid-request", async () => {
		await store.claim(userId, "k3", "h")
		await db
			.update(apiIdempotency)
			.set({ createdAt: sql`now() - interval '5 minutes'` })
			.where(and(eq(apiIdempotency.userId, userId), eq(apiIdempotency.key, "k3")))
		expect(await store.claim(userId, "k3", "h")).toEqual({ kind: "fresh" })
		// Taken over: it is fresh again, so a third send waits.
		expect(await store.claim(userId, "k3", "h")).toEqual({ kind: "busy" })
	})

	it("lets only one of many sends at once run", async () => {
		const claims = await Promise.all(
			Array.from({ length: 20 }, () => store.claim(userId, "k4", "h")),
		)
		expect(claims.filter((c) => c.kind === "fresh")).toHaveLength(1)
		expect(claims.filter((c) => c.kind === "busy")).toHaveLength(19)
	})
})
