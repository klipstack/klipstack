import type {
	Endpoints,
	Highlight,
	HighlightColor,
	InputBody,
	KlipstackClient,
} from "@klipstack/sdk"
import { errorDetails, KlipstackApiError } from "@klipstack/sdk"

/**
 * The changes made on this phone that the server has not taken yet, so highlights, notes and the
 * reading position work without a connection (the "Offline sync for the iPhone app" design).
 * Each change is a command the API already has, kept in SQLite in the documents folder (never the
 * cache, which iOS may clear) and sent in order when the server can be reached. Each is sent with
 * its own `Idempotency-Key`, so a change whose answer was lost is never made twice; a highlight
 * carries the id made here, so changes to it can wait in line behind it.
 *
 * Screens show the server's copy with the changes still waiting on top (`overlay`). This file has
 * no React Native in it: `outbox-store.ts` opens the database and runs the sender.
 */

export type ResizeBody = InputBody<Endpoints["highlights.resize"]>

export type Change =
	/** `shown`: the highlight as the reader draws it until the server has it. */
	| { kind: "highlight.create"; articleId: string; shown: Highlight }
	| {
			kind: "highlight.update"
			articleId: string
			highlightId: string
			change: { note?: string | null; color?: HighlightColor }
	  }
	| { kind: "highlight.resize"; articleId: string; highlightId: string; body: ResizeBody }
	| { kind: "highlight.delete"; articleId: string; highlightId: string }
	/** `shown`: the highlight as it was, to draw it again. */
	| { kind: "highlight.restore"; articleId: string; highlightId: string; shown: Highlight }
	/** `base`: the note this one replaces, as the server dated it; undefined: no check. */
	| { kind: "note.set"; articleId: string; note: string | null; base?: string | null }
	| {
			kind: "position.set"
			articleId: string
			position: number
			cycle?: number
			listened?: boolean
	  }

/** `conflict`: the note changed elsewhere (`theirs`); the reader chooses (`resolveNote`). */
export type EntryState = "pending" | "sending" | "failed" | "conflict"

export interface Entry {
	seq: number
	/** Sent as the `Idempotency-Key`. */
	id: string
	change: Change
	state: EntryState
	attempts: number
	/** A refusal's message, or for a conflict the note as the server has it (JSON). */
	error: string | null
}

/** What the outbox needs of a database: expo-sqlite's sync calls, or node:sqlite's in tests. */
export interface Sql {
	exec(source: string): void
	run(source: string, ...params: SqlValue[]): void
	all<T>(source: string, ...params: SqlValue[]): T[]
}
export type SqlValue = string | number | null

/** The note as the server has it, from a `note_changed` refusal. */
export type TheirNote = { note: string | null; noteUpdatedAt: string | null }

/** The database's version: each step below runs once, in order. */
const MIGRATIONS = [
	`create table outbox (
		seq integer primary key autoincrement,
		id text not null unique,
		article_id text not null,
		target text not null,
		kind text not null,
		change text not null,
		state text not null default 'pending',
		attempts integer not null default 0,
		error text,
		created_at integer not null
	);
	create index outbox_article on outbox (article_id);
	create table note_base (article_id text primary key, updated_at text);`,
	// Whose changes these are: the account they are sent as (\`adopt\`).
	`create table meta (key text primary key, value text not null);`,
]

type Row = {
	seq: number
	id: string
	change: string
	state: EntryState
	attempts: number
	error: string | null
}

const toEntry = (row: Row): Entry => ({
	seq: row.seq,
	id: row.id,
	change: JSON.parse(row.change) as Change,
	state: row.state,
	attempts: row.attempts,
	error: row.error,
})

/** What one entry's send came to. */
export type Outcome =
	/** The server took it. */
	| { kind: "sent"; entry: Entry }
	/** Refused for good: it would be refused again. */
	| { kind: "failed"; entry: Entry; error: KlipstackApiError }
	| { kind: "conflict"; entry: Entry; theirs: TheirNote }
	/** No connection, or the server is down or busy: the rest waits. */
	| { kind: "stopped"; error: unknown }

export function createOutbox({
	sql,
	newId,
	now = Date.now,
}: {
	sql: Sql
	/** A new UUID, for the idempotency keys and the highlights made here. */
	newId: () => string
	now?: () => number
}) {
	const listeners = new Set<() => void>()
	const changed = () => {
		for (const listener of listeners) listener()
	}

	sql.exec("pragma journal_mode = wal")
	const [{ user_version: version } = { user_version: 0 }] = sql.all<{ user_version: number }>(
		"pragma user_version",
	)
	for (let v = version; v < MIGRATIONS.length; v++) {
		sql.exec(`begin; ${MIGRATIONS[v]}; pragma user_version = ${v + 1}; commit;`)
	}
	// A send the app was closed during: whether it landed is unknown, and its key makes sending
	// it again safe.
	sql.run("update outbox set state = 'pending' where state = 'sending'")

	function transaction<T>(work: () => T): T {
		sql.exec("begin immediate")
		try {
			const result = work()
			sql.exec("commit")
			return result
		} catch (error) {
			sql.exec("rollback")
			throw error
		}
	}

	const targetOf = (c: Change) =>
		"highlightId" in c ? c.highlightId : c.kind === "highlight.create" ? c.shown.id : c.articleId

	function insert(change: Change) {
		sql.run(
			"insert into outbox (id, article_id, target, kind, change, created_at) values (?, ?, ?, ?, ?, ?)",
			newId(),
			change.articleId,
			targetOf(change),
			change.kind,
			JSON.stringify(change),
			now(),
		)
	}

	/** The entries for `target` of these kinds still waiting here (not on their way). */
	const waiting = (target: string, kinds: Change["kind"][], states: EntryState[] = ["pending"]) =>
		sql
			.all<Row>(
				`select seq, id, change, state, attempts, error from outbox
				where target = ? and kind in (${kinds.map(() => "?").join(", ")})
				and state in (${states.map(() => "?").join(", ")}) order by seq`,
				target,
				...kinds,
				...states,
			)
			.map(toEntry)

	/**
	 * Never sent, so its key was never used: a later change can be folded into it. One sent before
	 * may have landed with its answer lost; its key now stands for what it said then, so a change
	 * after it goes in line as one of its own.
	 */
	const unsent = (e: Entry) => e.attempts === 0
	const remove = (seqs: number[]) => {
		for (const seq of seqs) sql.run("delete from outbox where seq = ?", seq)
	}
	const rewrite = (seq: number, change: Change) =>
		sql.run("update outbox set change = ? where seq = ?", JSON.stringify(change), seq)

	/** The note as the server dated it, last read or written here; undefined: never read. */
	function noteBase(articleId: string): string | null | undefined {
		const [row] = sql.all<{ updated_at: string | null }>(
			"select updated_at from note_base where article_id = ?",
			articleId,
		)
		return row ? row.updated_at : undefined
	}
	const setNoteBase = (articleId: string, at: string | null) =>
		sql.run(
			"insert into note_base (article_id, updated_at) values (?, ?) on conflict (article_id) do update set updated_at = excluded.updated_at",
			articleId,
			at,
		)

	/**
	 * Keeps a change to send. Changes still waiting are folded together where the server would end
	 * the same: a highlight made and deleted here is never sent, notes and positions keep only the
	 * latest. Returns false when nothing is left to send.
	 */
	function add(change: Change): boolean {
		const kept = transaction(() => {
			switch (change.kind) {
				case "highlight.create":
					insert(change)
					return true
				case "highlight.update": {
					const [made] = waiting(change.highlightId, ["highlight.create"]).filter(unsent)
					if (made && made.change.kind === "highlight.create") {
						rewrite(made.seq, { ...made.change, shown: { ...made.change.shown, ...change.change } })
						return true
					}
					const [earlier] = waiting(change.highlightId, ["highlight.update"]).filter(unsent)
					if (earlier && earlier.change.kind === "highlight.update") {
						rewrite(earlier.seq, {
							...earlier.change,
							change: { ...earlier.change.change, ...change.change },
						})
						return true
					}
					insert(change)
					return true
				}
				case "highlight.resize": {
					const [made] = waiting(change.highlightId, ["highlight.create"]).filter(unsent)
					if (made && made.change.kind === "highlight.create") {
						const { start, end, quote } = change.body
						rewrite(made.seq, {
							...made.change,
							shown: { ...made.change.shown, start, end, quote },
						})
						return true
					}
					// Moved twice: once, from where the server last had it.
					const [earlier] = waiting(change.highlightId, ["highlight.resize"]).filter(unsent)
					if (earlier && earlier.change.kind === "highlight.resize") {
						rewrite(earlier.seq, {
							...change,
							body: { ...change.body, previous: earlier.change.body.previous },
						})
						return true
					}
					insert(change)
					return true
				}
				case "highlight.delete": {
					// Refused ones too: the server has nothing of them.
					const all = waiting(
						change.highlightId,
						["highlight.create", "highlight.update", "highlight.resize", "highlight.restore"],
						["pending", "failed"],
					)
					const gone = (e: Entry) => e.state === "failed" || unsent(e)
					// Made here and never sent: nothing for the server to delete.
					const made = all.find((e) => e.change.kind === "highlight.create")
					if (made && gone(made)) {
						remove(all.map((e) => e.seq))
						return false
					}
					remove(all.filter(gone).map((e) => e.seq))
					insert(change)
					return true
				}
				case "highlight.restore": {
					const deletes = waiting(change.highlightId, ["highlight.delete"]).filter(unsent)
					remove(deletes.map((e) => e.seq))
					if (deletes.length > 0) return false
					insert(change)
					return true
				}
				case "note.set": {
					// The latest note only, written over the one the change before it replaced. A conflict
					// (refused, so its key is free) stays one until the reader chooses.
					const earlier = waiting(change.articleId, ["note.set"], ["pending", "conflict"])
					const open = earlier.filter((e) => unsent(e) || e.state === "conflict").at(-1)
					if (open && open.change.kind === "note.set") {
						rewrite(open.seq, { ...change, base: open.change.base })
						return true
					}
					// Behind one that may have landed: once it has, this one is rebased on it (`sendOne`).
					const before = earlier.at(-1)
					const base =
						before?.change.kind === "note.set" ? before.change.base : noteBase(change.articleId)
					insert(base === undefined ? change : { ...change, base })
					return true
				}
				case "position.set": {
					remove(waiting(change.articleId, ["position.set"]).map((e) => e.seq))
					insert(change)
					return true
				}
			}
		})
		changed()
		return kept
	}

	function entries(articleId?: string): Entry[] {
		return sql
			.all<Row>(
				`select seq, id, change, state, attempts, error from outbox
				${articleId ? "where article_id = ?" : ""} order by seq`,
				...(articleId ? [articleId] : []),
			)
			.map(toEntry)
	}

	/** The next entry to send. A note in conflict waits for the reader (`resolveNote`). */
	function next(): Entry | null {
		const [row] = sql.all<Row>(
			`select seq, id, change, state, attempts, error from outbox
			where state = 'pending' order by seq limit 1`,
		)
		return row ? toEntry(row) : null
	}

	async function sendOne(entry: Entry, send: (entry: Entry) => Promise<unknown>): Promise<Outcome> {
		sql.run("update outbox set state = 'sending', attempts = attempts + 1 where seq = ?", entry.seq)
		let result: unknown
		try {
			result = await send(entry)
		} catch (error) {
			const theirs = errorDetails(error, "note_changed")
			if (theirs) {
				sql.run(
					"update outbox set state = 'conflict', error = ? where seq = ?",
					JSON.stringify(theirs),
					entry.seq,
				)
				return { kind: "conflict", entry, theirs }
			}
			if (refusedForGood(error)) {
				sql.run(
					"update outbox set state = 'failed', error = ? where seq = ?",
					error.message,
					entry.seq,
				)
				return { kind: "failed", entry, error }
			}
			sql.run("update outbox set state = 'pending' where seq = ?", entry.seq)
			return { kind: "stopped", error }
		}
		transaction(() => {
			remove([entry.seq])
			if (entry.change.kind === "note.set") {
				const at = (result as { noteUpdatedAt?: string | null } | undefined)?.noteUpdatedAt
				if (at !== undefined) {
					setNoteBase(entry.change.articleId, at)
					// Written after this one, over it.
					for (const later of waiting(entry.change.articleId, ["note.set"]))
						if (later.change.kind === "note.set") rewrite(later.seq, { ...later.change, base: at })
				}
			}
		})
		return { kind: "sent", entry }
	}

	return {
		add,
		entries,
		/** Whether anything for this article (or at all) waits to be sent. */
		waitingCount(articleId?: string): number {
			return entries(articleId).filter((e) => e.state !== "failed").length
		},
		/**
		 * The note as the server dated it when read: what the next note change replaces. Kept
		 * only while no note change waits, which already says what it replaces.
		 */
		noteRead(articleId: string, updatedAt: string | null | undefined) {
			if (updatedAt === undefined) return
			if (waiting(articleId, ["note.set"], ["pending", "sending", "conflict"]).length > 0) return
			setNoteBase(articleId, updatedAt)
		},
		/** The note as the server has it, when this article's waiting note was refused for it. */
		noteConflict(articleId: string): TheirNote | null {
			const [held] = waiting(articleId, ["note.set"], ["conflict"])
			return held ? (JSON.parse(held.error ?? "{}") as TheirNote) : null
		},
		/**
		 * The account these changes are sent as. Another account's (left by a sign-out that could
		 * not clear them) are dropped: nothing is ever sent as someone else.
		 */
		adopt(accountId: string) {
			const [row] = sql.all<{ value: string }>("select value from meta where key = 'owner'")
			if (row?.value === accountId) return
			transaction(() => {
				if (row) sql.exec("delete from outbox; delete from note_base;")
				sql.run(
					"insert into meta (key, value) values ('owner', ?) on conflict (key) do update set value = excluded.value",
					accountId,
				)
			})
			changed()
		},
		/** The reader chose after a conflict: their note (`saved`), or this one over it. */
		resolveNote(articleId: string, choice: "saved" | "mine") {
			transaction(() => {
				for (const e of waiting(articleId, ["note.set"], ["conflict"])) {
					const theirs = JSON.parse(e.error ?? "{}") as TheirNote
					setNoteBase(articleId, theirs.noteUpdatedAt ?? null)
					if (choice === "saved") remove([e.seq])
					else if (e.change.kind === "note.set") {
						rewrite(e.seq, { ...e.change, base: theirs.noteUpdatedAt ?? null })
						sql.run("update outbox set state = 'pending', error = null where seq = ?", e.seq)
					}
				}
			})
			changed()
		},
		/** Takes refused changes off the list once the reader has seen them. */
		dismissFailed(articleId?: string) {
			remove(
				entries(articleId)
					.filter((e) => e.state === "failed")
					.map((e) => e.seq),
			)
			changed()
		},
		/**
		 * Sends what waits, one at a time and in order, until done or the server can't be reached.
		 * `onOutcome` hears each one.
		 */
		async drain(
			send: (entry: Entry) => Promise<unknown>,
			onOutcome: (outcome: Outcome) => void = () => {},
		): Promise<"done" | "stopped"> {
			for (let entry = next(); entry; entry = next()) {
				const outcome = await sendOne(entry, send)
				changed()
				onOutcome(outcome)
				if (outcome.kind === "stopped") return "stopped"
			}
			return "done"
		},
		/** Everything, at sign-out. */
		clear() {
			sql.exec("delete from outbox; delete from note_base; delete from meta;")
			changed()
		},
		subscribe(listener: () => void): () => void {
			listeners.add(listener)
			return () => {
				listeners.delete(listener)
			}
		},
	}
}

export type Outbox = ReturnType<typeof createOutbox>

/**
 * A refusal that would come again: the request itself is wrong, or what it changes is gone. Not a
 * lost connection, a server error or a rate limit, which pass.
 */
function refusedForGood(error: unknown): error is KlipstackApiError {
	return (
		error instanceof KlipstackApiError &&
		error.status >= 400 &&
		error.status < 500 &&
		error.status !== 401 &&
		error.status !== 408 &&
		error.status !== 426 &&
		error.status !== 429
	)
}

/** Sends one change through the API, with its key. */
export function sendChange(
	client: KlipstackClient,
	{ id: key, change: c }: Entry,
): Promise<unknown> {
	const idempotencyKey = key
	switch (c.kind) {
		case "highlight.create": {
			const h = c.shown
			return client.call("highlights.create", {
				params: { id: c.articleId },
				body: {
					id: h.id,
					quote: h.quote,
					start: h.start,
					end: h.end,
					prefix: h.prefix,
					suffix: h.suffix,
					color: h.color,
					...(h.note ? { note: h.note } : {}),
				},
				idempotencyKey,
			})
		}
		case "highlight.update":
			return client.call("highlights.update", {
				params: { id: c.highlightId },
				body: c.change,
				idempotencyKey,
			})
		case "highlight.resize":
			return client.call("highlights.resize", {
				params: { id: c.highlightId },
				body: c.body,
				idempotencyKey,
			})
		case "highlight.delete":
			return client.call("highlights.delete", { params: { id: c.highlightId }, idempotencyKey })
		case "highlight.restore":
			return client.call("highlights.restore", { params: { id: c.highlightId }, idempotencyKey })
		case "note.set":
			return client.call("articles.setNote", {
				params: { id: c.articleId },
				body: {
					note: c.note?.trim() ? c.note : null,
					...(c.base === undefined ? {} : { expectedUpdatedAt: c.base }),
				},
				idempotencyKey,
			})
		case "position.set":
			return client.call("articles.setPosition", {
				params: { id: c.articleId },
				body: { position: c.position, cycle: c.cycle, listened: c.listened },
				idempotencyKey,
			})
	}
}

/**
 * The article's highlights as the server sent them (`base`), with the changes still waiting here
 * on top, in order. Applied to the base one at a time, as each is sent, it keeps the base current.
 */
export function overlay(base: Highlight[], waiting: Entry[]): Highlight[] {
	let list = base
	for (const { change, state } of waiting) {
		// A refused change shows no more.
		if (state === "failed") continue
		list = applyChange(list, change)
	}
	return list
}

export function applyChange(list: Highlight[], c: Change): Highlight[] {
	switch (c.kind) {
		case "highlight.create":
		case "highlight.restore":
			return list.some((h) => h.id === c.shown.id) ? list : [...list, c.shown]
		case "highlight.update":
			return list.map((h) => (h.id === c.highlightId ? { ...h, ...c.change } : h))
		case "highlight.resize": {
			const { start, end, quote } = c.body
			return list.map((h) => (h.id === c.highlightId ? { ...h, start, end, quote } : h))
		}
		case "highlight.delete":
			return list.filter((h) => h.id !== c.highlightId)
		default:
			return list
	}
}

/**
 * The copy of an article kept for offline reading, with a change the server took: so the article,
 * opened offline later, shows it even though it was kept before it.
 */
export function withSent<
	T extends { highlights: Highlight[]; note: string | null; position?: number },
>(details: T, c: Change): T {
	if (c.kind === "note.set") return { ...details, note: c.note?.trim() ? c.note : null }
	if (c.kind === "position.set") return { ...details, position: c.position }
	return { ...details, highlights: applyChange(details.highlights, c) }
}

/** The article's note with the change still waiting here, if any; `note` otherwise. */
export function noteWithWaiting(note: string | null, waiting: Entry[]): string | null {
	let shown = note
	for (const { change, state } of waiting)
		if (change.kind === "note.set" && state !== "failed") shown = change.note
	return shown
}

/**
 * A time-ordered UUID (v7), as the server makes them (`newId` in @klipstack/db), from 16 random
 * bytes (`random`).
 */
export function uuidv7(random: Uint8Array, at = Date.now()): string {
	const bytes = random.slice(0, 16)
	let ms = at
	for (let i = 5; i >= 0; i--) {
		bytes[i] = ms % 256
		ms = Math.floor(ms / 256)
	}
	bytes[6] = 0x70 | ((bytes[6] ?? 0) & 0x0f)
	bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f)
	const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
