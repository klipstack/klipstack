import { index, pgTable, primaryKey, smallint, text, timestamp } from "drizzle-orm/pg-core"
import { user } from "./auth"

/**
 * API writes sent with an `Idempotency-Key`: a phone sending its changes again after a lost
 * answer gets the first answer back instead of the change made twice
 * (apps/web/app/services/idempotency.server.ts). One row per user and key: claimed while the
 * request runs (`status` null), then the success it answered. Failures are not kept: they changed
 * nothing, and the next send runs again. Deleted after `IDEMPOTENCY_DAYS` by the worker's purge.
 */
export const apiIdempotency = pgTable(
	"api_idempotency",
	{
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		key: text("key").notNull(),
		/** The endpoint, its parameters and its body, hashed: the key may name only that request. */
		requestHash: text("request_hash").notNull(),
		/** The answer's status; null while the request runs. */
		status: smallint("status"),
		/** The answer's JSON; null for an empty one. */
		body: text("body"),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		primaryKey({ columns: [t.userId, t.key] }),
		index("api_idempotency_created_idx").on(t.createdAt),
	],
)

/** How long a key answers the same: longer than a phone stays offline, as a rule. */
export const IDEMPOTENCY_DAYS = 30
