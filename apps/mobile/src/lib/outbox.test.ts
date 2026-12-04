import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { type Highlight, KlipstackApiError } from "@klipstack/sdk"
import { afterEach, describe, expect, it } from "vitest"
import { createOutbox, type Entry, overlay, sendChange, type Sql, uuidv7, withSent } from "./outbox"

/** The outbox over a real SQLite file, as the phone keeps it; only the network is faked. */
const dirs: string[] = []
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function file() {
	const dir = mkdtempSync(join(tmpdir(), "outbox-"))
	dirs.push(dir)
	return join(dir, "klipstack.db")
}

function open(path: string) {
	const db = new DatabaseSync(path)
	const sql: Sql = {
		exec: (source) => db.exec(source),
		run: (source, ...params) => void db.prepare(source).run(...params),
		all: <T>(source: string, ...params: (string | number | null)[]) =>
			db.prepare(source).all(...params) as T[],
	}
	let n = 0
	return createOutbox({ sql, newId: () => `op-${++n}-${Math.random()}` })
}

const ARTICLE = "01930000-0000-7000-8000-000000000001"

function highlight(id: string, quote = "a passage"): Highlight {
	return {
		id,
		quote,
		note: null,
		color: "yellow",
		createdAt: "2026-12-04T00:00:00.000Z",
		article: { id: ARTICLE, title: "On a plane", site: null, url: "https://example.com/a" },
		prefix: "",
		suffix: "",
		start: 0,
		end: quote.length,
	}
}

/** A server that takes every change and records what it was sent. */
function server() {
	const sent: Entry[] = []
	let noteAt = 0
	return {
		sent,
		send: async (entry: Entry) => {
			sent.push(entry)
			if (entry.change.kind === "note.set")
				return { note: entry.change.note, noteUpdatedAt: `2026-12-04T00:00:0${++noteAt}.000Z` }
			return {}
		},
	}
}

const offline = () => new TypeError("fetch failed: The Internet connection appears to be offline.")

describe("the outbox", () => {
	it("keeps changes across a restart, and sends one cut off mid-send again with its key", async () => {
		const path = file()
		const first = open(path)
		first.add({ kind: "highlight.create", articleId: ARTICLE, shown: highlight("h1") })
		first.add({ kind: "position.set", articleId: ARTICLE, position: 0.4, cycle: 2 })
		// The app closes while the first change is on its way.
		let started!: () => void
		const onItsWay = new Promise<void>((resolve) => {
			started = resolve
		})
		void first.drain(() => {
			started()
			return new Promise(() => {})
		})
		await onItsWay
		const key = first.entries()[0]?.id

		const again = open(path)
		const { sent, send } = server()
		expect(await again.drain(send)).toBe("done")
		expect(sent.map((e) => [e.change.kind, e.state])).toEqual([
			["highlight.create", "pending"],
			["position.set", "pending"],
		])
		expect(sent[0]?.id).toBe(key)
		expect(again.entries()).toEqual([])
	})

	it("sends nothing for a highlight made and deleted here, and only the latest of a note", async () => {
		const outbox = open(file())
		outbox.add({ kind: "highlight.create", articleId: ARTICLE, shown: highlight("h1") })
		outbox.add({
			kind: "highlight.update",
			articleId: ARTICLE,
			highlightId: "h1",
			change: { color: "blue" },
		})
		expect(outbox.add({ kind: "highlight.delete", articleId: ARTICLE, highlightId: "h1" })).toBe(
			false,
		)
		outbox.noteRead(ARTICLE, "2026-12-03T10:00:00.000Z")
		outbox.add({ kind: "note.set", articleId: ARTICLE, note: "Fir" })
		outbox.add({ kind: "note.set", articleId: ARTICLE, note: "First thoughts" })
		// A color and a note on a highlight made here go out with it.
		outbox.add({ kind: "highlight.create", articleId: ARTICLE, shown: highlight("h2") })
		outbox.add({
			kind: "highlight.update",
			articleId: ARTICLE,
			highlightId: "h2",
			change: { note: "Why?", color: "pink" },
		})

		const { sent, send } = server()
		await outbox.drain(send)
		expect(sent.map((e) => e.change)).toEqual([
			{
				kind: "note.set",
				articleId: ARTICLE,
				note: "First thoughts",
				base: "2026-12-03T10:00:00.000Z",
			},
			{
				kind: "highlight.create",
				articleId: ARTICLE,
				shown: { ...highlight("h2"), note: "Why?", color: "pink" },
			},
		])
	})

	it("deletes on the server a highlight it already has, and an undo before then sends nothing", async () => {
		const outbox = open(file())
		const { sent, send } = server()
		outbox.add({ kind: "highlight.create", articleId: ARTICLE, shown: highlight("h1") })
		await outbox.drain(send)
		outbox.add({ kind: "highlight.delete", articleId: ARTICLE, highlightId: "h1" })
		expect(
			outbox.add({
				kind: "highlight.restore",
				articleId: ARTICLE,
				highlightId: "h1",
				shown: highlight("h1"),
			}),
		).toBe(false)
		await outbox.drain(send)
		outbox.add({ kind: "highlight.delete", articleId: ARTICLE, highlightId: "h1" })
		await outbox.drain(send)
		expect(sent.map((e) => e.change.kind)).toEqual(["highlight.create", "highlight.delete"])
	})

	it("writes each note over the one the server last had, and holds one written elsewhere meanwhile", async () => {
		const outbox = open(file())
		const { sent, send } = server()
		outbox.noteRead(ARTICLE, null)
		outbox.add({ kind: "note.set", articleId: ARTICLE, note: "One" })
		await outbox.drain(send)
		outbox.add({ kind: "note.set", articleId: ARTICLE, note: "One, two" })
		await outbox.drain(send)
		expect(sent.map((e) => e.change.kind === "note.set" && e.change.base)).toEqual([
			null,
			"2026-12-04T00:00:01.000Z",
		])

		// The web changed it meanwhile: refused, held, and the reader chooses.
		outbox.add({ kind: "note.set", articleId: ARTICLE, note: "Mine" })
		const theirs = { note: "Theirs", noteUpdatedAt: "2026-12-04T09:00:00.000Z" }
		const outcomes: string[] = []
		await outbox.drain(
			async () => {
				throw new KlipstackApiError(409, "note_changed", "Changed.", { details: theirs })
			},
			(o) => outcomes.push(o.kind),
		)
		expect(outcomes).toEqual(["conflict"])
		// Typing on while it waits changes what it holds, not whether it waits.
		outbox.add({ kind: "note.set", articleId: ARTICLE, note: "Mine, longer" })
		await outbox.drain(send)
		expect(sent).toHaveLength(2)
		outbox.resolveNote(ARTICLE, "mine")
		await outbox.drain(send)
		expect(sent[2]?.change).toMatchObject({ note: "Mine, longer", base: theirs.noteUpdatedAt })

		outbox.add({ kind: "note.set", articleId: ARTICLE, note: "Lost" })
		await outbox.drain(async () => {
			throw new KlipstackApiError(409, "note_changed", "Changed.", { details: theirs })
		})
		outbox.resolveNote(ARTICLE, "saved")
		expect(outbox.entries()).toEqual([])
	})

	it("writes a note typed while the last one was on its way over the one that landed", async () => {
		const outbox = open(file())
		const { sent, send } = server()
		outbox.noteRead(ARTICLE, null)
		outbox.add({ kind: "note.set", articleId: ARTICLE, note: "One" })
		await outbox.drain(async (entry) => {
			// Typed while "One" is on its way.
			if (sent.length === 0) outbox.add({ kind: "note.set", articleId: ARTICLE, note: "One, two" })
			return send(entry)
		})
		expect(sent.map((e) => e.change.kind === "note.set" && [e.change.note, e.change.base])).toEqual(
			[
				["One", null],
				["One, two", "2026-12-04T00:00:01.000Z"],
			],
		)
	})

	it("stops at a lost connection and keeps the order; a refusal is set aside and the rest goes on", async () => {
		const outbox = open(file())
		outbox.add({ kind: "highlight.create", articleId: ARTICLE, shown: highlight("h1") })
		outbox.add({ kind: "highlight.create", articleId: ARTICLE, shown: highlight("h2", "gone") })
		outbox.add({ kind: "position.set", articleId: ARTICLE, position: 0.5 })
		expect(
			await outbox.drain(async () => {
				throw offline()
			}),
		).toBe("stopped")
		expect(outbox.waitingCount(ARTICLE)).toBe(3)

		const { sent, send } = server()
		await outbox.drain(async (entry) => {
			if (entry.change.kind === "highlight.create" && entry.change.shown.id === "h2")
				throw new KlipstackApiError(422, "no_match", "That passage is not in the article.")
			return send(entry)
		})
		expect(sent.map((e) => e.change.kind)).toEqual(["highlight.create", "position.set"])
		const [failed] = outbox.entries()
		expect(failed).toMatchObject({ state: "failed", error: "That passage is not in the article." })
		expect(outbox.waitingCount()).toBe(0)
		// It no longer shows.
		expect(overlay([highlight("h1")], outbox.entries(ARTICLE)).map((h) => h.id)).toEqual(["h1"])
	})

	it("shows the server's highlights with the changes still waiting on top", () => {
		const outbox = open(file())
		outbox.add({ kind: "highlight.create", articleId: ARTICLE, shown: highlight("new") })
		outbox.add({
			kind: "highlight.update",
			articleId: ARTICLE,
			highlightId: "kept",
			change: { note: "Offline note" },
		})
		outbox.add({ kind: "highlight.delete", articleId: ARTICLE, highlightId: "gone" })
		const shown = overlay([highlight("kept"), highlight("gone")], outbox.entries(ARTICLE))
		expect(shown.map((h) => [h.id, h.note])).toEqual([
			["kept", "Offline note"],
			["new", null],
		])
	})
})

/**
 * A server with the API's Idempotency-Key rules (`router.server.ts`): a key sent again with the same
 * request replays its answer, with another request is refused; and the note's `expectedUpdatedAt`.
 * `loseAnswer` makes the next change land and its answer never arrive.
 */
const at = (n: number) => `2026-12-04T00:00:0${n}.000Z`

function keyedServer() {
	const keys = new Map<string, string>()
	const state = {
		note: null as string | null,
		noteAt: at(0),
		highlights: new Map<string, Highlight>(),
	}
	let lose = false
	let n = 0
	async function send(entry: Entry) {
		const c = entry.change
		const request = JSON.stringify(c)
		const seen = keys.get(entry.id)
		if (seen !== undefined && seen !== request)
			throw new KlipstackApiError(
				400,
				"invalid_request",
				"Idempotency-Key sent with another request.",
			)
		if (seen === undefined) {
			if (c.kind === "note.set") {
				if (c.base !== undefined && c.base !== state.noteAt)
					throw new KlipstackApiError(409, "note_changed", "Changed.", {
						details: { note: state.note, noteUpdatedAt: state.noteAt },
					})
				state.note = c.note
				state.noteAt = at(++n)
			}
			if (c.kind === "highlight.create") state.highlights.set(c.shown.id, c.shown)
			if (c.kind === "highlight.update") {
				const h = state.highlights.get(c.highlightId)
				if (!h) throw new KlipstackApiError(404, "not_found", "Not found.")
				state.highlights.set(h.id, { ...h, ...c.change })
			}
			if (c.kind === "highlight.delete") state.highlights.delete(c.highlightId)
			keys.set(entry.id, request)
			// Lost on its way back: a send again replays the answer.
			if (lose) {
				lose = false
				throw new TypeError("The network connection was lost.")
			}
		}
		return c.kind === "note.set" ? { note: state.note, noteUpdatedAt: state.noteAt } : {}
	}
	return { state, send, loseAnswer: () => void (lose = true) }
}

describe("a change whose answer was lost", () => {
	it("is never changed afterwards: what comes after it goes in line behind it", async () => {
		const outbox = open(file())
		const s = keyedServer()
		const failed: string[] = []
		const drain = () =>
			outbox.drain(s.send, (o) => void (o.kind === "failed" && failed.push(o.error.message)))
		outbox.noteRead(ARTICLE, at(0))

		// The note lands; its answer never arrives. Typing on must not reuse its key.
		outbox.add({ kind: "note.set", articleId: ARTICLE, note: "One" })
		s.loseAnswer()
		expect(await drain()).toBe("stopped")
		outbox.add({ kind: "note.set", articleId: ARTICLE, note: "One, two" })
		expect(await drain()).toBe("done")

		// So does a highlight; then its color changes.
		outbox.add({ kind: "highlight.create", articleId: ARTICLE, shown: highlight("h1") })
		s.loseAnswer()
		expect(await drain()).toBe("stopped")
		outbox.add({
			kind: "highlight.update",
			articleId: ARTICLE,
			highlightId: "h1",
			change: { color: "blue" },
		})
		expect(await drain()).toBe("done")

		// And another; then it is deleted: the server has it, so the delete is sent.
		outbox.add({ kind: "highlight.create", articleId: ARTICLE, shown: highlight("h2") })
		s.loseAnswer()
		expect(await drain()).toBe("stopped")
		expect(outbox.add({ kind: "highlight.delete", articleId: ARTICLE, highlightId: "h2" })).toBe(
			true,
		)

		expect(await drain()).toBe("done")
		expect(failed).toEqual([])
		expect(s.state.note).toBe("One, two")
		expect(s.state.highlights.get("h1")?.color).toBe("blue")
		expect(s.state.highlights.has("h2")).toBe(false)
		expect(outbox.entries()).toEqual([])
	})
})

describe("what the outbox keeps", () => {
	it("keeps a note refused for a change made elsewhere across a restart, until the reader chooses", async () => {
		const path = file()
		const s = keyedServer()
		s.state.noteAt = at(9)
		const first = open(path)
		first.noteRead(ARTICLE, at(0))
		first.add({ kind: "note.set", articleId: ARTICLE, note: "Mine" })
		// No reader is open to hear the conflict.
		const outcomes: string[] = []
		await first.drain(s.send, (o) => outcomes.push(o.kind))
		expect(outcomes).toEqual(["conflict"])
		const again = open(path)
		expect(again.noteConflict(ARTICLE)).toEqual({ note: null, noteUpdatedAt: at(9) })
		again.resolveNote(ARTICLE, "mine")
		expect(again.noteConflict(ARTICLE)).toBeNull()
		await again.drain(s.send)
		expect(s.state.note).toBe("Mine")
	})

	it("never sends one account's changes as another's: a new account drops them, the same keeps them", () => {
		const path = file()
		const outbox = open(path)
		outbox.adopt("account-a")
		outbox.add({ kind: "note.set", articleId: ARTICLE, note: "A's note" })
		outbox.adopt("account-a")
		expect(outbox.entries()).toHaveLength(1)
		// A sign-out that could not clear them, then B signs in.
		const later = open(path)
		later.adopt("account-b")
		expect(later.entries()).toEqual([])
	})

	it("forgets everything at sign-out, also after a restart", () => {
		const path = file()
		const outbox = open(path)
		outbox.adopt("account-a")
		outbox.noteRead(ARTICLE, at(0))
		outbox.add({ kind: "note.set", articleId: ARTICLE, note: "Private" })
		outbox.clear()
		const again = open(path)
		expect(again.entries()).toEqual([])
		// No base left: a note written next is sent without a check, as on a fresh install.
		again.add({ kind: "note.set", articleId: ARTICLE, note: "B" })
		expect(again.entries()[0]?.change).not.toHaveProperty("base")
	})

	it("keeps a change refused as signed out (401) waiting, to send once signed in again", async () => {
		const outbox = open(file())
		outbox.add({ kind: "position.set", articleId: ARTICLE, position: 0.3 })
		const kinds: string[] = []
		await outbox.drain(
			async () => {
				throw new KlipstackApiError(401, "unauthorized", "Sign in again.")
			},
			(o) => kinds.push(o.kind),
		)
		expect(kinds).toEqual(["stopped"])
		expect(outbox.entries()[0]?.state).toBe("pending")
	})
})

describe("withSent", () => {
	it("puts a change the server took into the copy kept for offline reading", () => {
		const kept = { highlights: [highlight("h1"), highlight("h2")], note: "Old", position: 0.1 }
		let now = withSent(kept, { kind: "highlight.delete", articleId: ARTICLE, highlightId: "h1" })
		now = withSent(now, {
			kind: "highlight.update",
			articleId: ARTICLE,
			highlightId: "h2",
			change: { color: "pink" },
		})
		now = withSent(now, { kind: "note.set", articleId: ARTICLE, note: " ", base: null })
		now = withSent(now, { kind: "position.set", articleId: ARTICLE, position: 0.6 })
		expect(now).toEqual({
			highlights: [{ ...highlight("h2"), color: "pink" }],
			note: null,
			position: 0.6,
		})
		expect(kept.highlights).toHaveLength(2)
	})
})

describe("sendChange", () => {
	it("calls the API's command with the entry's id as its Idempotency-Key", async () => {
		const calls: unknown[][] = []
		const client = { call: async (...args: unknown[]) => void calls.push(args) } as never
		const h = { ...highlight("h1"), color: "blue" as const, note: "why" }
		await sendChange(client, {
			seq: 1,
			id: "key-1",
			change: { kind: "highlight.create", articleId: ARTICLE, shown: h },
			state: "pending",
			attempts: 0,
			error: null,
		})
		await sendChange(client, {
			seq: 2,
			id: "key-2",
			change: { kind: "note.set", articleId: ARTICLE, note: "  ", base: "T1" },
			state: "pending",
			attempts: 0,
			error: null,
		})
		expect(calls).toEqual([
			[
				"highlights.create",
				{
					params: { id: ARTICLE },
					body: {
						id: "h1",
						quote: h.quote,
						start: 0,
						end: h.end,
						prefix: "",
						suffix: "",
						color: "blue",
						note: "why",
					},
					idempotencyKey: "key-1",
				},
			],
			[
				"articles.setNote",
				{
					params: { id: ARTICLE },
					body: { note: null, expectedUpdatedAt: "T1" },
					idempotencyKey: "key-2",
				},
			],
		])
	})
})

describe("uuidv7", () => {
	it("is a v7 UUID the server takes, ordered by time", () => {
		const random = new Uint8Array(16).fill(0xff)
		const early = uuidv7(random, Date.UTC(2026, 11, 4))
		const later = uuidv7(new Uint8Array(16), Date.UTC(2026, 11, 4) + 1)
		expect(early).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
		// The first 48 bits are the time in milliseconds.
		expect(early.replaceAll("-", "").slice(0, 12)).toBe(
			Date.UTC(2026, 11, 4).toString(16).padStart(12, "0"),
		)
		expect(early < later).toBe(true)
	})
})
