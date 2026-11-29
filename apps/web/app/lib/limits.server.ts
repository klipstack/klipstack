import { estimateCostUsd, type TokenCounts } from "@klipstack/ai"
import {
	accountBilling,
	addUsage,
	and,
	db,
	monthOf,
	eq,
	type PlanState,
	planColumns,
	type SQL,
	sql,
	subscriptions,
	topicLimits,
	translationCap,
	type Tx,
	type UsageMetric,
	type UserRole,
	usageCounts,
	user,
} from "@klipstack/db"
import { logError } from "@klipstack/log"
import type { AiAllowance } from "./ai-threads"
import { AppError } from "./app-error"
import { env } from "./env.server"

/**
 * Per-account caps. Unlike the rate limits, they are counted in the database, so they hold across
 * deploys and machines. They follow the account's plan (`PlanState`): with billing off, every
 * account has the `LIMIT_*` numbers; with it on, the trial's or the paid plan's. Admins ask the AI
 * more whatever the plan.
 */
export interface Limits {
	/** New articles a calendar month (UTC), however they were saved. */
	saves: number
	/** Captured pages, extracted versions and rehosted images, in bytes. */
	storage: number
	/** Feeds followed at once. */
	feeds: number
	/** Editions published for the first time, a calendar month (UTC). */
	editions: number
	/** Highlights shared at a new public address, a calendar month (UTC). */
	shares: number
	/** Questions sent to the AI (answers, follow-ups, retries), a calendar month (UTC). */
	ai: number
	/** Fact checks (each searches the web, and costs far more than a question), a calendar month. */
	factChecks: number
	/** Translation credits, a calendar month (UTC): one per started thousand words translated. */
	translations: number
}

export type LimitName = keyof Limits

/** Where the account stands with billing: its state, and when that ends (or ended). */
export interface Plan {
	state: PlanState
	until: Date | null
}

/** The account's plan and caps, read together. An account that is gone has today's caps. */
async function standing(userId: string): Promise<Plan & { limits: Limits }> {
	const plan = planColumns(env.BILLING_STARTS_AT ?? null)
	const [account] = await db
		.select({ role: user.role, state: plan.state, until: plan.until })
		.from(user)
		.leftJoin(accountBilling, eq(accountBilling.userId, user.id))
		.where(eq(user.id, userId))
	const state = account?.state ?? "unbilled"
	return {
		state,
		until: account?.until ?? null,
		limits: limitsForRole(account?.role ?? "user", state),
	}
}

export async function limitsFor(userId: string): Promise<Limits> {
	return (await standing(userId)).limits
}

export async function planOf(userId: string): Promise<Plan> {
	const { state, until } = await standing(userId)
	return { state, until }
}

/** The caps of an account with that role and plan: admins ask the AI more. */
export function limitsForRole(role: UserRole, state: PlanState = "unbilled"): Limits {
	const limits =
		state === "unbilled" ? defaultLimits() : state === "free" ? paidLimits() : trialLimits()
	return role === "admin"
		? {
				...limits,
				ai: env.LIMIT_AI_PER_MONTH_ADMIN,
				factChecks: env.LIMIT_FACT_CHECKS_PER_MONTH_ADMIN,
				translations: translationCap(role, state),
			}
		: limits
}

/** The caps of an account with nothing special about it while billing is off: the env's numbers. */
export function defaultLimits(): Limits {
	return {
		saves: env.LIMIT_SAVES_PER_MONTH,
		storage: env.LIMIT_STORAGE_MB * 1024 * 1024,
		feeds: env.LIMIT_FEEDS,
		editions: env.LIMIT_EDITIONS_PER_MONTH,
		shares: env.LIMIT_SHARES_PER_MONTH,
		ai: env.LIMIT_AI_PER_MONTH,
		factChecks: env.LIMIT_FACT_CHECKS_PER_MONTH,
		translations: translationCap("user", "unbilled"),
	}
}

/** A trial's caps; a lapsed account shows them too, though it can add nothing. */
function trialLimits(): Limits {
	return {
		saves: env.LIMIT_TRIAL_SAVES_PER_MONTH,
		storage: env.LIMIT_TRIAL_STORAGE_MB * 1024 * 1024,
		feeds: env.LIMIT_TRIAL_FEEDS,
		editions: env.LIMIT_TRIAL_EDITIONS_PER_MONTH,
		shares: env.LIMIT_TRIAL_SHARES_PER_MONTH,
		ai: env.LIMIT_TRIAL_AI_PER_MONTH,
		factChecks: env.LIMIT_TRIAL_FACT_CHECKS_PER_MONTH,
		translations: translationCap("user", "trial"),
	}
}

/** The paid plan's caps, for the accounts that have it free, too. */
function paidLimits(): Limits {
	return {
		saves: env.LIMIT_PAID_SAVES_PER_MONTH,
		storage: env.LIMIT_PAID_STORAGE_MB * 1024 * 1024,
		feeds: env.LIMIT_PAID_FEEDS,
		editions: env.LIMIT_PAID_EDITIONS_PER_MONTH,
		shares: env.LIMIT_PAID_SHARES_PER_MONTH,
		ai: env.LIMIT_PAID_AI_PER_MONTH,
		factChecks: env.LIMIT_PAID_FACT_CHECKS_PER_MONTH,
		translations: translationCap("user", "free"),
	}
}

/** The refusal of anything new to a lapsed account. */
function subscriptionRequired(endedAt: Date | null): AppError {
	const since = endedAt ? ` on ${day(endedAt)}` : ""
	return new AppError(
		"subscription_required",
		`This account's trial or free period ended${since}. Its library stays readable and can be exported, but nothing new can be added.`,
		{ details: endedAt ? { endedAt: endedAt.toISOString() } : {} },
	)
}

/** Refuses a lapsed account, and answers the caps of any other. */
async function limitsToAdd(userId: string): Promise<Limits> {
	const { state, until, limits } = await standing(userId)
	if (state === "lapsed") throw subscriptionRequired(until)
	return limits
}

/**
 * Refuses a lapsed account (`subscription_required`). The caps' checks do it themselves; this is
 * for what adds to the library without a cap: highlights and notes.
 */
export async function checkMayAdd(userId: string) {
	await limitsToAdd(userId)
}

/** The account may add to its library: not a lapsed one. For offers, before anything refuses. */
export async function mayAdd(userId: string): Promise<boolean> {
	return (await standing(userId)).state !== "lapsed"
}

export { monthOf } from "@klipstack/db"

const day = (date: Date) => date.toISOString().slice(0, 10)
const megabytes = (bytes: number) => Math.round(bytes / (1024 * 1024))

const MESSAGES: Record<LimitName, (max: number, resetsAt?: Date) => string> = {
	saves: (max, resetsAt) =>
		`This account saved ${max} articles this month, the most it can. Saving works again on ${day(resetsAt!)}.`,
	storage: (max) =>
		`This account stores ${megabytes(max)} MB, the most it can. Delete articles forever from the trash to make room.`,
	feeds: (max) =>
		`This account follows ${max} feeds, the most it can. Unfollow one to follow another.`,
	editions: (max, resetsAt) =>
		`This account published ${max} new editions this month, the most it can. Publishing works again on ${day(resetsAt!)}.`,
	shares: (max, resetsAt) =>
		`This account shared ${max} highlights this month, the most it can. Sharing works again on ${day(resetsAt!)}.`,
	ai: (max, resetsAt) =>
		`This account asked the AI ${max} times this month, the most it can. Asking works again on ${day(resetsAt!)}.`,
	factChecks: (max, resetsAt) =>
		`This account fact-checked ${max} passages this month, the most it can. Fact checks work again on ${day(resetsAt!)}.`,
	translations: (max, resetsAt) =>
		`This account has too few of its ${max} translation credits left this month for this article. Translating works again on ${day(resetsAt!)}.`,
}

/** The refusal at a cap. The monthly ones say when the count starts over. */
export function limitReached(limit: LimitName, max: number, resetsAt?: Date): AppError {
	return new AppError("limit_reached", MESSAGES[limit](max, resetsAt), {
		details: { limit, max, ...(resetsAt ? { resetsAt: resetsAt.toISOString() } : {}) },
	})
}

const bump = (
	runner: Pick<Tx, "insert">,
	userId: string,
	metric: UsageMetric,
	month = monthOf().month,
	by = 1,
) => addUsage(runner, userId, metric, by, month)

/**
 * One more refusal by a cap this month, for admins (`/admin/usage`). Outside the refused work's
 * transaction, which rolls back: the refusal itself stays counted.
 */
export async function countRefusal(userId: string) {
	await bump(db, userId, "refused")
}

/**
 * What an AI answer or brief cost, estimated from its tokens, added to the account's month for
 * `/admin/usage` when the provider finishes it: a retry or a delete later keeps it. One cut off
 * (the reader left, the provider failed) comes with no token counts, and is not priced.
 */
export async function recordAiSpend(userId: string, model: string, tokens: TokenCounts) {
	const micros = Math.round(estimateCostUsd(model, tokens) * 1_000_000)
	if (micros <= 0) return
	try {
		await bump(db, userId, "ai_spend", monthOf().month, micros)
	} catch (error) {
		// The answer is worth more than its estimate: it is saved all the same.
		logError("[ai] recording what an answer cost failed", error)
	}
}

/** Refuses at a cap, and counts the refusal. */
async function refuse(userId: string, limit: LimitName, max: number, resetsAt?: Date) {
	await countRefusal(userId)
	return limitReached(limit, max, resetsAt)
}

/**
 * Counts `by` more of `limit` (one) this month in the caller's transaction, and refuses past the
 * cap; the refusal rolls the count back with the rest. The row lock makes two at once take turns,
 * so they cannot both take the last one. Answers the count with this one, the cap, the month
 * counted in, and when it starts over.
 */
export async function countMonthly(
	tx: Tx,
	userId: string,
	limit: "saves" | "editions" | "shares" | "ai" | "factChecks" | "translations",
	by = 1,
): Promise<{ used: number; max: number; month: string; resetsAt: Date }> {
	const max = (await limitsToAdd(userId))[limit]
	// One month for the count and the date it starts over, even at midnight on the 1st.
	const { month, resetsAt } = monthOf()
	const used = await bump(tx, userId, limit === "factChecks" ? "fact_checks" : limit, month, by)
	if (used > max) throw await refuse(userId, limit, max, resetsAt)
	return { used, max, month, resetsAt }
}

/** The account's AI questions this month against its cap, for the reader. */
export async function aiAllowance(userId: string): Promise<AiAllowance> {
	const { month, resetsAt } = monthOf()
	const [limits, [row]] = await Promise.all([
		limitsFor(userId),
		db
			.select({ count: usageCounts.count })
			.from(usageCounts)
			.where(
				and(
					eq(usageCounts.userId, userId),
					eq(usageCounts.metric, "ai"),
					eq(usageCounts.month, month),
				),
			),
	])
	return { used: row?.count ?? 0, max: limits.ai, resetsAt: resetsAt.toISOString() }
}

/**
 * Each stored thing's size, by account: captured pages, extracted versions (the trash's too,
 * until they are deleted forever) and rehosted images. `octet_length` reads the stored size from
 * the value's header, without reading the value. `only` limits it to one account.
 */
export function storedBytes(only?: string): SQL {
	const of = (column: SQL) => (only ? sql`where ${column} = ${only}` : sql``)
	return sql`
		select a.user_id, a.bytes::bigint as bytes from assets a ${of(sql`a.user_id`)}
		union all
		select d.user_id, (octet_length(r.raw_html) + coalesce(octet_length(r.served_html), 0))::bigint
			from document_raw r
			join documents d on d.id = r.document_id ${of(sql`d.user_id`)}
		union all
		select d.user_id, (octet_length(v.html) + octet_length(v.text))::bigint from document_versions v
			join documents d on d.id = v.document_id ${of(sql`d.user_id`)}
	`
}

/**
 * Bytes the account stores (`storedBytes`). Computed on each call: fine while libraries hold
 * thousands of articles, not millions.
 */
export async function storageUsed(userId: string): Promise<number> {
	const result = await db.execute<{ bytes: string | null }>(
		sql`select coalesce(sum(s.bytes), 0) as bytes from (${storedBytes(userId)}) s`,
	)
	return Number(result.rows[0]?.bytes ?? 0)
}

/** Refuses when the account stores as much as it may. What is being stored now may go past it. */
export async function checkStorage(userId: string) {
	const max = (await limitsToAdd(userId)).storage
	if ((await storageUsed(userId)) >= max) throw await refuse(userId, "storage", max)
}

async function feedsFollowed(userId: string): Promise<number> {
	const [row] = await db
		.select({ n: sql<number>`count(*)::int` })
		.from(subscriptions)
		.where(eq(subscriptions.userId, userId))
	return row?.n ?? 0
}

/** How many more feeds the account may follow. Refuses a lapsed account. */
export async function feedsLeft(userId: string): Promise<number> {
	const max = (await limitsToAdd(userId)).feeds
	return Math.max(0, max - (await feedsFollowed(userId)))
}

/** Refuses a new follow at the cap. */
export async function checkFeeds(userId: string) {
	if ((await feedsLeft(userId)) <= 0)
		throw await refuse(userId, "feeds", (await limitsFor(userId)).feeds)
}

export interface Usage {
	saves: { used: number; max: number }
	storage: { used: number; max: number }
	feeds: { used: number; max: number }
	editions: { used: number; max: number }
	shares: { used: number; max: number }
	ai: { used: number; max: number }
	factChecks: { used: number; max: number }
	translations: { used: number; max: number }
	/** Articles sorted into topics this month (`LIMIT_TOPIC_SORTS_PER_MONTH`). */
	topicSorts: { used: number; max: number }
	/** Refusals by any cap this month: admins see it, the account does not. */
	refused: number
	/** When the monthly counts start over. */
	resetsAt: Date
}

/** Where the account stands against each cap, for Settings. */
export async function usageOf(userId: string): Promise<Usage> {
	const { month, resetsAt } = monthOf()
	const [limits, counts, storage, feeds] = await Promise.all([
		limitsFor(userId),
		db
			.select({ metric: usageCounts.metric, count: usageCounts.count })
			.from(usageCounts)
			.where(and(eq(usageCounts.userId, userId), eq(usageCounts.month, month))),
		storageUsed(userId),
		feedsFollowed(userId),
	])
	const counted = (metric: UsageMetric) => counts.find((c) => c.metric === metric)?.count ?? 0
	return {
		saves: { used: counted("saves"), max: limits.saves },
		storage: { used: storage, max: limits.storage },
		feeds: { used: feeds, max: limits.feeds },
		editions: { used: counted("editions"), max: limits.editions },
		shares: { used: counted("shares"), max: limits.shares },
		ai: { used: counted("ai"), max: limits.ai },
		factChecks: { used: counted("fact_checks"), max: limits.factChecks },
		translations: { used: counted("translations"), max: limits.translations },
		topicSorts: { used: counted("topic_sorts"), max: topicLimits().sorts },
		refused: counted("refused"),
		resetsAt,
	}
}
