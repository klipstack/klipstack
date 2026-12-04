import type { KlipstackClient } from "@klipstack/sdk"
import * as Crypto from "expo-crypto"
import { openDatabaseSync } from "expo-sqlite"
import { AppState } from "react-native"
import { loadArticle, saveArticle } from "./offline"
import {
	type Change,
	createOutbox,
	type Outbox,
	type Outcome,
	sendChange,
	uuidv7,
	withSent,
} from "./outbox"

/**
 * The phone's outbox (outbox.ts), in `klipstack.db` in the documents folder (expo-sqlite's
 * default directory, which iOS never clears), and its sender: once at launch, when the app comes
 * back to the foreground, right after each change, and again later, backing off, while the server
 * can't be reached.
 */

let outbox: Outbox | null = null

export function getOutbox(): Outbox {
	if (outbox) return outbox
	const db = openDatabaseSync("klipstack.db")
	outbox = createOutbox({
		sql: {
			exec: (source) => db.execSync(source),
			run: (source, ...params) => void db.runSync(source, params),
			all: <T>(source: string, ...params: (string | number | null)[]) =>
				db.getAllSync<T>(source, params),
		},
		newId: () => uuidv7(Crypto.getRandomBytes(16)),
	})
	return outbox
}

/** A highlight id made on this phone, as the server makes them. */
export const newHighlightId = () => uuidv7(Crypto.getRandomBytes(16))

// At most a minute: back in reach, a change should not wait long. Each try is one small request,
// and iOS pauses the timer while the app is in the background.
const RETRY_MS = [5_000, 15_000, 60_000]

let client: KlipstackClient | null = null
/** The client whose account the outbox was checked to belong to (`adopt`) before sending. */
let adopted: KlipstackClient | null = null
let running: Promise<void> | null = null
let again = false
let failures = 0
let timer: ReturnType<typeof setTimeout> | undefined
const outcomeListeners = new Set<(outcome: Outcome) => void>()

/** Hears what happens to each change sent (a refusal, a conflict), for the screen showing it. */
export function onOutcome(listener: (outcome: Outcome) => void): () => void {
	outcomeListeners.add(listener)
	return () => {
		outcomeListeners.delete(listener)
	}
}

/** Sends what waits now; a send already running sends again once it ends. */
export function flushOutbox(): Promise<void> {
	if (!client) return Promise.resolve()
	if (running) {
		again = true
		return running
	}
	clearTimeout(timer)
	const sending = client
	running = (async () => {
		// Once per sign-in, before anything is sent: whose changes these are.
		if (adopted !== sending) {
			const me = await sending.me()
			if (client !== sending) return "stopped" as const
			getOutbox().adopt(me.id)
			adopted = sending
		}
		return getOutbox().drain(
			(entry) => sendChange(sending, entry),
			(outcome) => {
				if (outcome.kind === "sent") keepSent(outcome.entry.change)
				for (const listener of outcomeListeners) listener(outcome)
			},
		)
	})()
		.then(
			(result) => result,
			() => "stopped" as const,
		)
		.then((result) => {
			running = null
			if (result === "stopped") {
				// Later, less often while it stays out of reach.
				const wait = RETRY_MS[Math.min(failures, RETRY_MS.length - 1)]
				failures++
				timer = setTimeout(() => void flushOutbox(), wait)
			} else failures = 0
			if (again) {
				again = false
				void flushOutbox()
			}
		})
	return running
}

/**
 * Keeps a change and starts sending it; false when nothing is left to send (see `add`). Signed
 * out, nothing is kept: a screen closing after sign-out must not leave its changes to the next.
 */
export function queueChange(change: Parameters<Outbox["add"]>[0]): boolean {
	if (!client) return false
	const kept = getOutbox().add(change)
	failures = 0
	void flushOutbox()
	return kept
}

/** Starts sending for this signed-in client; returns the function that stops it. */
export function startOutbox(signedIn: KlipstackClient): () => void {
	client = signedIn
	failures = 0
	void flushOutbox()
	const sub = AppState.addEventListener("change", (state) => {
		if (state !== "active") return
		failures = 0
		void flushOutbox()
	})
	return () => {
		sub.remove()
		clearTimeout(timer)
		if (client === signedIn) client = null
		if (adopted === signedIn) adopted = null
	}
}

/** At sign-out: nothing of this account may be sent by the next one. */
export function forgetOutbox(): void {
	clearTimeout(timer)
	client = null
	adopted = null
	getOutbox().clear()
}

/**
 * The server took a change: the article's copy kept for offline reading takes it too. Otherwise,
 * once nothing waits here, the article opened offline would show the copy from before it: a note
 * that looks empty, and written over, would replace the one saved.
 */
function keepSent(change: Change) {
	const kept = loadArticle(change.articleId)
	if (kept) saveArticle(withSent(kept.details, change), kept.stored, kept.savedAt)
}
