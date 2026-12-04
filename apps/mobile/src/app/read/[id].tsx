import type { HighlightColor } from "@klipstack/api-contract/enums"
import { endState, secondsToFinish } from "@klipstack/api-contract/reading"
import type {
	AiCitation,
	ArticleDetails,
	ArticleTopics,
	ArticleTranslation,
	Highlight,
} from "@klipstack/sdk"
import { createNoteAutosave, type NoteSaveStatus } from "@klipstack/sdk/note-autosave"
import { router, Stack, useLocalSearchParams } from "expo-router"
import { useCallback, useEffect, useRef, useState } from "react"
import {
	ActivityIndicator,
	Alert,
	Animated,
	AppState,
	Easing,
	Linking,
	PixelRatio,
	Pressable,
	Share,
	StyleSheet,
	Text,
	View,
} from "react-native"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { WebView } from "react-native-webview"
import type {
	ShouldStartLoadRequest,
	WebViewMessageEvent,
} from "react-native-webview/lib/WebViewTypes"
import { AiCard } from "@/components/ai-card"
import { AiConsentSheet } from "@/components/ai-consent-sheet"
import { AppearanceSheet } from "@/components/appearance-sheet"
import { askTitle, offerRestore } from "@/components/article-actions"
import { BriefSheet } from "@/components/brief-sheet"
import { ChatSheet } from "@/components/chat-sheet"
import { ContentsSheet } from "@/components/contents-sheet"
import { EditionNoteSheet } from "@/components/edition-note-sheet"
import { HighlightCard } from "@/components/highlight-card"
import { LinkArticleSheet } from "@/components/link-article-sheet"
import { LinkCard, type TappedLink } from "@/components/link-card"
import { ListenBar } from "@/components/listen-bar"
import type { NoteLinking } from "@/components/note-field"
import { NotesSheet } from "@/components/notes-sheet"
import { ReaderStatus } from "@/components/reader-status"
import { useShareSheet } from "@/components/share-sheet"
import { useTagSheet } from "@/components/tag-sheet"
import { useAiCards } from "@/lib/ai-cards"
import { createConsentGate } from "@/lib/ai-consent"
import { showToast, TOAST_MS, track } from "@/lib/article-changes"
import type { Meta } from "@/lib/article-meta"
import { retagged } from "@/lib/article-tags"
import { useAuth } from "@/lib/auth"
import { copyText } from "@/lib/clipboard"
import type { ColorSchemePref } from "@/lib/color-scheme"
import { afterMarking, withUndone } from "@/lib/draft-undo"
import { useEditions } from "@/lib/editions"
import { waitForExtraction } from "@/lib/extraction"
import { type FeedOffer, feedAfterLoad, feedError } from "@/lib/feed-offer"
import { finishOnLeave, showFinished } from "@/lib/finish-on-leave"
import { NOTE_UNDO_MS } from "@/lib/highlight-undo"
import { minutesLeft } from "@/lib/home"
import { errorMessage, t } from "@/lib/i18n"
import { inTime } from "@/lib/in-time"
import {
	canUseOffline,
	loadArticle,
	lostConnection,
	NOT_KEPT,
	saveArticle,
	type StoredHtml,
} from "@/lib/offline"
import { applyChange, type Change, noteWithWaiting, overlay, type TheirNote } from "@/lib/outbox"
import { flushOutbox, getOutbox, newHighlightId, onOutcome, queueChange } from "@/lib/outbox-store"
import { stampDegrees } from "@/lib/post-it"
import { useReadAloud } from "@/lib/read-aloud"
import { useReaderAi } from "@/lib/reader-ai"
import {
	dismissTranslation,
	isTranslationDismissed,
	loadColorScheme,
	loadTypePrefs,
	readerFolder,
	saveColorScheme,
	saveTypePrefs,
	storeAsset,
	writePage,
} from "@/lib/reader-files"
import {
	clampScale,
	feedOfferHtml,
	highlightsJson,
	localImages,
	readerHtml,
	sampleText,
	translationHtml,
} from "@/lib/reader-html"
import { type ReaderAction, readerActions } from "@/lib/reader-menu"
import { textScale, type TypePrefs } from "@/lib/reader-type"
import { createReadingSync } from "@/lib/reading-sync"
import { applyColorScheme, useColors } from "@/lib/theme"
import {
	languageName,
	type TranslationLanguages,
	translationBar,
	translationMenu,
} from "@/lib/translation"
import type {
	ContentsEntry,
	EndAction,
	FeedAction,
	PageEnd,
	PageMessage,
	PageNote,
	PageSelection,
	TranslationAction,
} from "@/page/messages"
import { dictation } from "../../../modules/klip-dictation"
import { canLookUp, lookUp } from "../../../modules/klip-lookup"

/**
 * An article, read in the app: its stored HTML through the API (no web session needed), shown in a
 * WebView styled like the web reader. The page is a file in the article's cache folder; its stored
 * images, which need the app's token, are downloaded there by the app and set as they land.
 */
export default function Reader() {
	// `highlight`: opened from the Highlights tab, at that highlight, with its card open. `notes`:
	// from Home's question about a note, with the notes sheet open.
	const {
		id,
		highlight: openAt,
		notes: openNotes,
	} = useLocalSearchParams<{ id: string; highlight?: string; notes?: string }>()
	const { state, apiUrl } = useAuth()
	const colors = useColors()
	const insets = useSafeAreaInsets()
	const client = state.status === "signed-in" ? state.client : null
	const editions = useEditions(client)
	const [article, setArticle] = useState<ArticleDetails | null>(null)
	// The site's feed, offered after the article (`feedOffer`), and the line's state as it follows.
	const [feed, setFeed] = useState<FeedOffer | null>(null)
	// The line as it is now, for a load that started before it changed.
	const feedNow = useRef(feed)
	feedNow.current = feed
	const tags = useTagSheet(client, (changed) => setArticle((a) => a && retagged(a, changed)))
	const shares = useShareSheet(client)
	const [page, setPage] = useState<{ uri: string; folder: string } | null>(null)
	const [error, setError] = useState<string | null>(null)
	/** Counts loads asked for after the first: the article changed on the server (`readPost`). */
	const [generation, setGeneration] = useState(0)
	// A failed save being read again (Try Again).
	const [retrying, setRetrying] = useState(false)
	// Its translation (`GET /articles/{id}/translation`), as the web reader offers and shows it: null
	// offline, or from a server without one. `original`: "Show original text", the original on
	// screen to read, without highlighting or AI. `dismissed`: "Not now", kept on the phone.
	const [translation, setTranslation] = useState<ArticleTranslation | null>(null)
	const [languages, setLanguages] = useState<TranslationLanguages>(NO_LANGUAGES)
	const [original, setOriginal] = useState(false)
	const [dismissed, setDismissed] = useState(() => isTranslationDismissed(id))
	const [translating, setTranslating] = useState(false)
	// The controls at the top float over the page, which runs under them; they hide while the reader
	// scrolls down, and the page says when (`controlsStep` in src/page/controls.ts). Shown while
	// loading.
	const [controls, setControls] = useState(true)
	const showControls = controls || !page
	const controlsHeight = useRef(insets.top + NAV_BAR)
	const web = useRef<WebView>(null)
	// Stored images already in the folder (asset id → file name), set once the page has loaded.
	const images = useRef(new Map<string, string>())
	const loaded = useRef(false)
	const showImage = (id: string, name: string) =>
		web.current?.injectJavaScript(
			`window.klipAsset && window.klipAsset(${JSON.stringify(id)}, ${JSON.stringify(name)}); true;`,
		)
	// The page's current selection, reported as it changes: what "Highlight" saves, by its place.
	const selection = useRef<PageSelection | null>(null)
	// The version the page's text is from: highlight handles move ends within it.
	const versionId = useRef<string | null>(null)
	const [saving, setSaving] = useState(false)
	const [notesOpen, setNotesOpen] = useState(false)
	// The notes sheet opens dictating: "Speak" at the end of the article read aloud.
	const [dictateNote, setDictateNote] = useState(false)
	const notesOpened = useRef(false)
	// The article note as typed, saved as it changes; set up once the details load.
	const [note, setNote] = useState("")
	const [noteStatus, setNoteStatus] = useState<NoteSaveStatus>("idle")
	const noteSave = useRef<ReturnType<typeof createNoteAutosave> | null>(null)
	const flushNote = () => void noteSave.current?.flush()
	// Moves when the note is replaced here by the one saved elsewhere: the end block's post-it shows
	// it even while it is written in (`PageNote.rev`).
	const [noteRev, setNoteRev] = useState(0)
	// The post-it at the end is being written in: the page's text menu is the system's then.
	const [noteFocused, setNoteFocused] = useState(false)
	// The post-it asked for an article to link (`[[`, `@` or its Link Article).
	const [pickingNoteLink, setPickingNoteLink] = useState(false)
	const askingNote = useRef(false)
	const mounted = useRef(true)
	// The note for the next edition's readers, from the end block: saved the same way.
	const [editionOpen, setEditionOpen] = useState(false)
	const [editionNote, setEditionNote] = useState("")
	const [editionStatus, setEditionStatus] = useState<NoteSaveStatus>("idle")
	const editionSave = useRef<ReturnType<typeof createNoteAutosave> | null>(null)
	const flushEditionNote = () => void editionSave.current?.flush()
	// Where the reader is, kept in the library as the web reader keeps it; set up once it's ready.
	const reading = useRef<ReturnType<typeof createReadingSync> | null>(null)
	// Finishing on the way out: the end came into view, after long enough on the page for what was
	// left to read (`needed`, set once the details load).
	const [reachedEnd, setReachedEnd] = useState(false)
	const [kept, setKept] = useState(false)
	const [seconds, setSeconds] = useState(0)
	const [needed, setNeeded] = useState<number | null>(null)
	// For the status line: set when the whole minute changes, not on every scroll.
	const [minutes, setMinutes] = useState<number | null>(null)
	// Text size and font, kept on the device; the page is written with them and changed in place.
	const [type, setType] = useState(loadTypePrefs)
	const typeAtLoad = useRef(type)
	const [appearanceOpen, setAppearanceOpen] = useState(false)
	// Light or dark mode, for the whole app; the page follows it (prefers-color-scheme).
	const [scheme, setScheme] = useState(loadColorScheme)
	// The article's headings, as the page found them (none with too few), and the section being read.
	const [contents, setContents] = useState<ContentsEntry[]>([])
	const [section, setSection] = useState(-1)
	const [contentsOpen, setContentsOpen] = useState(false)
	// How far down the reader is, 0–1: the status line's, moved without rendering the screen.
	const [line] = useState(() => new Animated.Value(0))
	// The AI about this article, with the `ai` feature: its brief, and questions about passages.
	const ai = useReaderAi(client, id, page !== null)
	const aiCards = useAiCards(client, id, ai)
	const openCard = aiCards.cards.find((c) => c.id === aiCards.openId) ?? null
	const chatCard = aiCards.cards.find((c) => c.action === "chat")
	// With AI answers turned off, the brief and the chat the article has, to read; nothing to ask.
	const briefShown = ai.asking || !!ai.brief.brief
	const chatShown = ai.asking || !!chatCard
	const [chatOpen, setChatOpen] = useState(false)
	const [briefOpen, setBriefOpen] = useState(false)
	// The sheet that asks before the first question goes to the AI, and what it was asked for.
	const [consentOpen, setConsentOpen] = useState(false)
	const [consenting, setConsenting] = useState(false)
	const [consentFailed, setConsentFailed] = useState(false)
	const [consentGate] = useState(() =>
		createConsentGate(() => {
			setConsentFailed(false)
			setConsentOpen(true)
		}),
	)
	// A citation followed from a sheet shows once the sheet is gone.
	const citeAfterSheet = useRef<AiCitation | null>(null)
	// Reading aloud: its language is guessed from the text when the article has none.
	const text = useRef("")
	const listen = useReadAloud({
		// The original's language is the translation's `from`, or guessed from its text.
		article: original && article ? { ...article, language: translation?.from ?? null } : article,
		textSample: () => text.current,
		inject: (script) => web.current?.injectJavaScript(script),
		// Listened to the end: so recorded, also with the screen locked, as reading to it is.
		onEnded: () => void reading.current?.listened(),
	})

	// Unsaved typing and the exact position go out when the app leaves the foreground and when the
	// reader closes. The home screen widget waits for the position (src/lib/widget.ts).
	useEffect(() => {
		const sub = AppState.addEventListener("change", (appState) => {
			if (appState !== "active") {
				void noteSave.current?.flush()
				void editionSave.current?.flush()
				const saving = reading.current?.flush()
				if (saving) void track(saving)
			}
		})
		return () => {
			mounted.current = false
			sub.remove()
			void noteSave.current?.flush()
			noteSave.current?.dispose()
			void editionSave.current?.flush()
			editionSave.current?.dispose()
			const saving = reading.current?.flush()
			if (saving) void track(saving)
			reading.current?.dispose()
		}
	}, [])

	// Ten seconds with the article on screen (and the app in front) count as reading it.
	useEffect(() => {
		if (!page) return
		let seconds = 0
		const timer = setInterval(() => {
			if (AppState.currentState !== "active") return
			if (++seconds >= 10) {
				reading.current?.engage()
				clearInterval(timer)
			}
		}, 1000)
		return () => clearInterval(timer)
	}, [page])

	// Seconds with the article on screen and the app in front, until they are enough.
	useEffect(() => {
		if (!page || needed === null || seconds >= needed) return
		const timer = setInterval(() => {
			if (AppState.currentState === "active") setSeconds((n) => n + 1)
		}, 1000)
		return () => clearInterval(timer)
	}, [page, needed, seconds])
	const end: PageEnd | null =
		article && needed !== null
			? {
					state: endState({
						finished: article.finished,
						reachedEnd,
						seconds,
						needed,
						kept,
					}),
					archived: article.location === "archive",
					starred: article.starred,
					editions,
					shortlisted: article.shortlisted,
					editionNote: editionNote.trim() ? editionNote : null,
				}
			: null
	const endJson = end ? JSON.stringify(end) : null
	useEffect(() => {
		if (!endJson || !loaded.current) return
		web.current?.injectJavaScript(`window.klipEnd && window.klipEnd(${endJson}); true;`)
	}, [endJson])
	// The article note on the end block's post-it: the notes sheet's note, so an edit in either
	// shows in the other.
	const pageNote: PageNote | null = article
		? {
				text: note,
				status: noteStatus,
				links: Object.fromEntries(
					article.noteLinks.to.flatMap((l) => (l.status === "ok" ? [] : [[l.id, l.status]])),
				),
				rev: noteRev,
			}
		: null
	const noteJson = pageNote ? JSON.stringify(pageNote) : null
	useEffect(() => {
		if (!noteJson || !loaded.current) return
		web.current?.injectJavaScript(`window.klipNote && window.klipNote(${noteJson}); true;`)
	}, [noteJson])
	// Leaving finishes it when the end block says so, as the screen unmounts (back, a swipe). Once.
	// Expo Router 58 has no event before a screen is removed; its `removed` comes after the unmount.
	const armed = useRef(false)
	armed.current = end?.state === "finishing"
	const leaving = useRef({ client, id, archived: false })
	leaving.current = { client, id, archived: article?.location === "archive" }
	const finishIfArmed = useCallback(() => {
		const { client: c, id: articleId, archived } = leaving.current
		if (!armed.current || !c || !articleId) return
		armed.current = false
		void finishOnLeave(c, articleId, archived)
	}, [])
	useEffect(() => finishIfArmed, [finishIfArmed])

	// Repaint when the highlights change after the page is up (it paints the first ones itself).
	// Only whether each has a note is painted (its tab): a note saved repaints when it starts or empties.
	// The original text, shown to read, has none: they are on the translation.
	const painted = article && !original ? highlightsJson(article.highlights) : null
	useEffect(() => {
		if (!painted || !loaded.current) return
		web.current?.injectJavaScript(
			`window.klipHighlights && window.klipHighlights(${painted}); true;`,
		)
	}, [painted])

	// The translation bar under the byline, drawn again as it changes after the page is up.
	const bar = translation
		? translationBar(translation, { languages, dismissed, original, busy: translating })
		: null
	const barHtml = translationHtml(bar)
	useEffect(() => {
		if (!loaded.current) return
		web.current?.injectJavaScript(
			`window.klipTranslation && window.klipTranslation(${JSON.stringify(barHtml)}); true;`,
		)
	}, [barHtml])
	// The line after the end block, drawn again as following the site's feed goes.
	const feedHtml = feedOfferHtml(feed)
	useEffect(() => {
		if (!loaded.current) return
		web.current?.injectJavaScript(
			`window.klipFeed && window.klipFeed(${JSON.stringify(feedHtml)}); true;`,
		)
	}, [feedHtml])
	// A translation on its way: asked after every few seconds. Done, the article opens again,
	// translated (its title, text and highlights); failed, the bar says so.
	const pendingTranslation = translation?.status === "pending"
	useEffect(() => {
		if (!client || !pendingTranslation) return
		const timer = setInterval(() => {
			void client.ai.translation(id).then(
				(next) => {
					if (next.status === "pending") return
					if (next.translated && !next.status) reopen()
					else setTranslation(next)
				},
				() => {},
			)
		}, TRANSLATION_POLL_MS)
		return () => clearInterval(timer)
	}, [client, id, pendingTranslation])

	// The highlight in the card, if open, is marked in the page.
	const [editing, setEditing] = useState<string | null>(null)
	// A highlight just made with Add Note: its card opens on the note's field.
	const [writing, setWriting] = useState<string | null>(null)
	const editingHighlight = article?.highlights.find((h) => h.id === editing) ?? null
	// The link tapped in the article, while its card is open.
	const [link, setLink] = useState<TappedLink | null>(null)
	const cardOpened = useRef(false)
	// A highlight picked in the notes sheet opens once the sheet is gone.
	const openAfterSheet = useRef<string | null>(null)
	// An article opened from a note, or from the sheet's Linked From, opens once the sheet or the
	// card is gone: a screen pushed under them would stay hidden.
	const openAfterClose = useRef<string | null>(null)
	const openPending = () => {
		const target = openAfterClose.current
		openAfterClose.current = null
		if (target) router.push({ pathname: "/read/[id]", params: { id: target } })
	}
	// For the note link picker: what the web's `[[` menu lists.
	const searchLinks = useCallback(
		async (q: string) => (client ? (await client.articles.search(q, { limit: 20 })).items : []),
		[client],
	)
	const recentLinks = useCallback(
		async () =>
			client ? (await client.articles.list({ view: "inbox", sort: "recent", limit: 9 })).items : [],
		[client],
	)
	useEffect(() => {
		if (!loaded.current) return
		web.current?.injectJavaScript(
			`window.klipActive && window.klipActive(${JSON.stringify(editing)}); true;`,
		)
	}, [editing])
	// The part of the screen the card covers: the highlight is kept above it.
	const [covered, setCovered] = useState(0)
	// The AI threads' passages are underlined: those about the text on the page.
	const threadsJson = JSON.stringify(
		aiCards.cards
			.filter((c) => c.action !== "chat" && !c.orphaned && c.versionId === versionId.current)
			.map(({ id: threadId, start, end }) => ({ id: threadId, start, end })),
	)
	useEffect(() => {
		if (!loaded.current) return
		web.current?.injectJavaScript(`window.klipThreads && window.klipThreads(${threadsJson}); true;`)
	}, [threadsJson])
	useEffect(() => {
		if (!loaded.current) return
		web.current?.injectJavaScript(
			`window.klipThreadFocus && window.klipThreadFocus(${JSON.stringify(aiCards.openId)}); true;`,
		)
	}, [aiCards.openId])
	// After the threads: the page knows a new card's passage by then.
	const revealed = editing ?? aiCards.openId
	useEffect(() => {
		if (!loaded.current) return
		const at = revealed ? covered : 0
		web.current?.injectJavaScript(
			`window.klipReveal && window.klipReveal(${JSON.stringify(revealed)}, ${at}); true;`,
		)
	}, [revealed, covered])

	useEffect(() => {
		if (!client || !id) return
		let live = true
		;(async () => {
			try {
				// Online, the article is kept for offline reading; offline, the kept copy opens.
				let details: ArticleDetails
				let stored: StoredHtml | null = null
				// Its topics and what to read next in them, online only: a kept copy's would go stale.
				// Without them (an older server, a failed or slow call) the article opens all the same.
				let topics: ArticleTopics | null = null
				// Its translation and the account's languages: none offline, or from an older server.
				let translated: ArticleTranslation | null = null
				let chosen: TranslationLanguages | null = null
				// The site's feed to follow, online only, as its topics: a kept copy's would go stale.
				let offer: string | null = null
				try {
					details = await client.articles.get(id)
					if (details.status === "ready") {
						;[stored, topics, translated, chosen] = await Promise.all([
							client.articles.html(id, original ? { original: true } : {}),
							inTime(client.articles.topics(id), TOPICS_WAIT_MS),
							inTime(client.ai.translation(id), TOPICS_WAIT_MS),
							inTime(client.translationLanguages.get(), TOPICS_WAIT_MS),
						])
						// The copy kept for offline reading is the version the article shows.
						if (!original) saveArticle(details, stored)
						offer = details.feedOffer ?? null
					}
					// The note's date as the server has it now: what the next note change replaces.
					getOutbox().noteRead(id, details.noteUpdatedAt)
				} catch (e) {
					// The kept copy's note may be older than one written since: its date says nothing.
					const kept = canUseOffline(e) ? loadArticle(id) : null
					if (!kept) throw lostConnection(e) ? new Error(NOT_KEPT) : e
					details = kept.details
					stored = kept.stored
				}
				if (!live) return
				// The changes made on this phone and not sent yet show over what the server sent.
				const outbox = getOutbox()
				const waiting = outbox.entries(id)
				details = {
					...details,
					highlights: overlay(details.highlights, waiting),
					note: noteWithWaiting(details.note, waiting),
				}
				// The article as it is now: a failure of a load before it no longer says anything.
				setError(null)
				setArticle(details)
				setTranslation(translated)
				const line = feedAfterLoad(feedNow.current, id, offer, details.site ?? hostOf(details.url))
				setFeed(line)
				if (chosen) setLanguages(chosen)
				setNote(details.note ?? "")
				noteSaveFrom.current(details.note ?? "")
				// A note refused while no reader was open (sent from elsewhere in the app) asks now.
				const held = outbox.noteConflict(id)
				if (held) noteChangedFrom.current(held)
				setEditionNote(details.editionNote ?? "")
				editionSave.current?.dispose()
				editionSave.current = createNoteAutosave({
					initial: details.editionNote ?? "",
					onStatus: setEditionStatus,
					save: async (text) => {
						await client.articles.setEditionNote(id, text.trim() ? text : null)
					},
				})
				if (details.status !== "ready" || !stored) return
				// Servers before the reading endpoints send no position: resume at the furthest point.
				const position = details.position ?? details.progress
				// Opened at a highlight, or at the top (readerHtml's `restorable`): the whole article.
				setNeeded(
					secondsToFinish(
						details.readingMinutes,
						!openAt && position >= 0.05 && position <= 0.95 ? position : 0,
					),
				)
				reading.current?.dispose()
				// Opened from Home to write its note, it isn't read again: opening it would start a new
				// reading (after a day), at the top, and its finish would no longer be asked about.
				reading.current = openNotes
					? null
					: createReadingSync({
							opened: details.opened,
							position,
							cycle: details.readingCycle ?? 0,
							open: () => client.articles.open(id),
							// Kept on the phone and sent when it can be: it never fails here.
							save: async (at, cycle, listened) => {
								queueChange({ kind: "position.set", articleId: id, position: at, cycle, listened })
							},
						})
				versionId.current = stored.versionId
				text.current = sampleText(stored.html)
				const sizes = new Map(details.images.map((image) => [image.id, image]))
				const html = localImages(stored.html, sizes)
				if (!live) return
				const folder = readerFolder(id)
				const byline = bylineOf(details)
				const file = writePage(
					folder,
					readerHtml({
						title: details.title ?? details.url,
						byline: [byline.source, byline.time].filter(Boolean).join(" · "),
						stamp: { degrees: stampDegrees(details.id), shown: details.finished },
						via: details.via,
						topics,
						feed: line,
						translation: translated
							? translationBar(translated, {
									languages: chosen ?? NO_LANGUAGES,
									dismissed: isTranslationDismissed(id),
									original,
								})
							: null,
						html: html.html,
						highlights: original ? [] : details.highlights,
						fontScale: textScale(typeAtLoad.current.size, PixelRatio.getFontScale()),
						sans: typeAtLoad.current.sans,
						position,
						highlight: openAt,
						top: controlsHeight.current,
					}),
				)
				setPage({ uri: file.uri, folder: folder.uri })
				// Four at a time; an image that fails to download stays a placeholder.
				const queue = [...html.ids]
				const worker = async () => {
					for (let asset = queue.shift(); asset && live; asset = queue.shift()) {
						const name = await storeAsset(folder, asset, client).catch(() => null)
						if (!name || !live) continue
						images.current.set(asset, name)
						if (loaded.current) showImage(asset, name)
					}
				}
				await Promise.all([worker(), worker(), worker(), worker()])
			} catch (e) {
				if (live) setError(errorMessage(e))
			}
		})()
		return () => {
			live = false
		}
	}, [client, id, openAt, openNotes, generation, original])

	/**
	 * The article was saved through a post that shared it: read the post instead. The server
	 * extracts the post again; the page loads again once it is ready.
	 */
	async function readPost() {
		if (!client) return
		try {
			const { queued } = await client.articles.readPost(id)
			if (!queued) return
			clearPage()
			await waitForExtraction(client, id)
		} catch (e) {
			Alert.alert(t("reader.failed.switchToPost"), errorMessage(e))
		}
		setGeneration((n) => n + 1)
	}

	/** The page goes, to be written anew: nothing is injected until the next one has loaded. */
	function clearPage() {
		loaded.current = false
		setPage(null)
	}

	/**
	 * Opens the article again as the server now shows it (translated, or its original back), or
	 * its original text to read (`showOriginal`). The page is written anew, so it goes first.
	 */
	function reopen(showOriginal = false) {
		clearPage()
		setOriginal(showOriginal)
		setGeneration((n) => n + 1)
	}

	/** Translates the article (again), for credits; a translation made before shows at once. */
	async function translate() {
		if (!client) return
		setTranslating(true)
		try {
			const { status } = await client.ai.translate(id)
			if (status === "translated") reopen()
			else setTranslation((tr) => tr && { ...tr, status: "pending" })
		} catch (e) {
			const code = (e as { code?: unknown } | null)?.code
			showToast({
				message:
					code === "limit_reached"
						? t("reader.translation.noCredits")
						: code === "already_pending"
							? t("reader.translation.pending", {
									language: languageName(translation?.target ?? "en"),
								})
							: t("reader.translation.error"),
			})
		} finally {
			setTranslating(false)
		}
	}

	/** Puts the original back as the version the article shows, as the web's menu does. */
	async function originalLanguage() {
		if (!client) return
		try {
			await client.ai.showOriginal(id)
			reopen()
		} catch (e) {
			showToast({ message: errorMessage(e) })
		}
	}

	/** Never or always translate a language: in the bar at once, then on the account. */
	async function chooseLanguage(language: string, choice: "never" | "always") {
		if (!client) return
		setLanguages((l) => ({ ...l, [choice]: [...l[choice], language] }))
		showToast({
			message: t(
				choice === "never" ? "reader.translation.neverDone" : "reader.translation.alwaysDone",
				{ language: languageName(language) },
			),
		})
		try {
			setLanguages(await client.translationLanguages.set(language, choice))
		} catch {
			setLanguages((l) => ({ ...l, [choice]: l[choice].filter((code) => code !== language) }))
			showToast({ message: t("reader.translation.languageFailed") })
		}
	}

	function translationAction(action: TranslationAction) {
		switch (action) {
			case "translate":
				return void translate()
			case "not-now":
				dismissTranslation(id)
				return setDismissed(true)
			case "never":
				if (translation?.language) void chooseLanguage(translation.language, "never")
				return
			case "always":
				if (translation?.from) void chooseLanguage(translation.from, "always")
				return
			case "original":
			case "translation":
				return reopen(action === "original")
		}
	}

	/** The save failed: the server reads the page again; the reader loads again once it is done. */
	async function retry() {
		if (!client) return
		setRetrying(true)
		try {
			const { queued } = await client.articles.retry(id)
			if (queued) await waitForExtraction(client, id)
		} catch (e) {
			Alert.alert(t("reader.failed.retry"), errorMessage(e))
		}
		setRetrying(false)
		setGeneration((n) => n + 1)
	}

	/**
	 * The note's autosave, from `initial`: each save is kept on the phone and sent when it can be
	 * (src/lib/outbox.ts), over the note the server had when it was read.
	 */
	function startNoteSave(initial: string) {
		noteSave.current?.dispose()
		noteSave.current = createNoteAutosave({
			initial,
			onStatus: setNoteStatus,
			save: async (text) => {
				queueChange({ kind: "note.set", articleId: id, note: text.trim() ? text : null })
			},
		})
	}

	/**
	 * The note changed elsewhere since it was read, and this one was refused: the reader chooses,
	 * as in the web's Notebook. The saved note replaces theirs, or theirs goes over it, knowingly.
	 */
	function noteChanged(now: TheirNote) {
		if (askingNote.current || !mounted.current) return
		askingNote.current = true
		Alert.alert(
			t("reader.noteChanged.title"),
			t("reader.noteChanged.message"),
			[
				{
					text: t("reader.noteChanged.useSaved"),
					onPress: () => {
						askingNote.current = false
						getOutbox().resolveNote(id, "saved")
						const text = now.note ?? ""
						setNote(text)
						setNoteRev((n) => n + 1)
						startNoteSave(text)
						setNoteStatus("idle")
					},
				},
				{
					text: t("reader.noteChanged.keepMine"),
					onPress: () => {
						askingNote.current = false
						getOutbox().resolveNote(id, "mine")
						void flushOutbox()
					},
				},
			],
			{ cancelable: false },
		)
	}

	const noteChangedFrom = useRef(noteChanged)
	noteChangedFrom.current = noteChanged

	// What happens to this article's changes once sent: a note written elsewhere asks, a refusal
	// says so, and a highlight made here takes its place in reading order once the server has it.
	const outcomeFor = useRef<(outcome: Parameters<Parameters<typeof onOutcome>[0]>[0]) => void>(
		() => {},
	)
	outcomeFor.current = (outcome) => {
		if (outcome.kind === "stopped" || outcome.entry.change.articleId !== id) return
		if (outcome.kind === "conflict") return noteChanged(outcome.theirs)
		if (outcome.kind === "failed") {
			showToast({ message: t("reader.offline.notSynced", { error: errorMessage(outcome.error) }) })
			getOutbox().dismissFailed(id)
			return void reloadHighlights()
		}
		if (outcome.entry.change.kind === "highlight.create") void reloadHighlights()
	}
	useEffect(() => onOutcome((outcome) => outcomeFor.current(outcome)), [])

	// Whether this article's note is still only on this phone.
	const [noteWaiting, setNoteWaiting] = useState(false)
	useEffect(() => {
		const outbox = getOutbox()
		const check = () =>
			setNoteWaiting(
				outbox.entries(id).some((e) => e.change.kind === "note.set" && e.state !== "failed"),
			)
		check()
		return outbox.subscribe(check)
	}, [id])

	const noteSaveFrom = useRef(startNoteSave)
	noteSaveFrom.current = startNoteSave

	function changeType(next: TypePrefs) {
		setType(next)
		typeAtLoad.current = next
		saveTypePrefs(next)
		const size = 16 * clampScale(textScale(next.size, PixelRatio.getFontScale()))
		web.current?.injectJavaScript(
			`window.klipType && window.klipType(${size}, ${next.sans}); true;`,
		)
	}

	function changeScheme(next: ColorSchemePref) {
		setScheme(next)
		saveColorScheme(next)
		applyColorScheme(next)
	}

	async function update(changes: {
		starred?: boolean
		shortlisted?: boolean
		location?: "inbox" | "archive"
		finished?: boolean
	}) {
		if (!client || !article) return
		const before = article
		// Back to the library, or unread: leaving keeps it that way.
		if (changes.location === "inbox" || changes.finished === false) setKept(true)
		// Leaving after this changes nothing more.
		if (changes.location === "archive" || changes.finished) {
			armed.current = false
			setKept(true)
		}
		// Finishing archives too, as in the lists.
		setArticle({ ...article, ...changes, ...(changes.finished ? { location: "archive" } : {}) })
		try {
			const result = await client.articles.update([article.id], changes)
			if (changes.finished) showFinished(client, result.undo, before.location === "archive")
			// Out of the draft in progress: Undo puts it back, marked again.
			afterMarking(client, changes, result, (items) => setArticle((a) => withUndone(a, items)))
			// Out of the inbox (finishing archives too): back to the list, which no longer shows it.
			// Unread too, as on the web: reading on would open it again.
			if (changes.location === "archive" || changes.finished !== undefined) router.back()
		} catch (e) {
			setArticle(before)
			Alert.alert(t("common.failed.notSaved"), errorMessage(e))
		}
	}

	// The new title at once, in the page's heading too; the old one back when the server refuses.
	async function rename(title: string) {
		if (!client || !article) return
		const before = article.title
		const show = (shown: string | null) => {
			setArticle((current) => current && { ...current, title: shown })
			web.current?.injectJavaScript(
				`(function(){var h=document.querySelector("body > header > h1");if(h)h.textContent=${JSON.stringify(shown ?? article.url)};})(); true;`,
			)
		}
		show(title)
		try {
			await track(client.articles.rename(article.id, title))
		} catch (e) {
			show(before)
			Alert.alert(t("common.failed.notRenamed"), errorMessage(e))
		}
	}

	/** To the trash, and back to the list, with the toast's Undo: the card menu's Delete. */
	async function trash() {
		if (!client || !article) return
		armed.current = false
		setKept(true)
		try {
			const { trashed } = await track(client.articles.trash([article.id]))
			if (trashed.length) offerRestore(client, trashed, () => {})
			router.back()
		} catch (e) {
			Alert.alert(t("common.failed.notDeleted"), errorMessage(e))
		}
	}

	/** Out of the trash, where it was before; one saved again since stays there. */
	async function restore() {
		if (!client || !article) return
		try {
			const { restored } = await track(client.articles.restore([article.id]))
			if (restored.length) setArticle({ ...article, trashedAt: null })
			else showToast({ message: t("reader.toasts.stillInTrash") })
		} catch (e) {
			Alert.alert(t("reader.failed.notRestored"), errorMessage(e))
		}
	}

	/** Gone for good, highlights and notes too: it asks first, as in the Trash. */
	function purge() {
		if (!client || !article) return
		const c = client
		const gone = article.id
		Alert.alert(t("reader.purge.title"), t("reader.purge.message"), [
			{ text: t("common.actions.cancel"), style: "cancel" },
			{
				text: t("common.actions.deleteForever"),
				style: "destructive",
				onPress: () =>
					void track(c.articles.purge([gone])).then(
						() => router.back(),
						(e: unknown) => Alert.alert(t("common.failed.notDeleted"), errorMessage(e)),
					),
			},
		])
	}

	function onMessage(event: WebViewMessageEvent) {
		// The page is ours (src/page/reader-page.ts), and its messages are `PageMessage`s.
		let message: PageMessage
		try {
			message = JSON.parse(event.nativeEvent.data) as PageMessage
		} catch {
			return
		}
		if (listen.onMessage(message)) return
		switch (message.type) {
			case "controls":
				setControls(message.shown)
				break
			case "reading": {
				Animated.timing(line, {
					toValue: message.position,
					duration: 250,
					easing: Easing.linear,
					useNativeDriver: true,
				}).start()
				reading.current?.scrolled(message.position, message.moved)
				if (message.ended) setReachedEnd(true)
				// At the end, the end block says the rest.
				setMinutes(
					minutesLeft({
						readingMinutes: message.ended ? null : (article?.readingMinutes ?? null),
						progress: message.position,
					}),
				)
				break
			}
			case "end":
				endAction(message.action)
				break
			case "note":
				setNote(message.text)
				noteSave.current?.change(message.text)
				break
			case "note-focus":
				setNoteFocused(message.focused)
				if (!message.focused) flushNote()
				break
			case "note-link":
				openLink({ href: `${apiUrl}/read/${message.id}`, text: "" })
				break
			case "note-pick":
				setPickingNoteLink(true)
				break
			case "highlight":
				aiCards.close()
				setEditing(message.id)
				break
			case "thread":
				setEditing(null)
				aiCards.open(message.id)
				break
			case "outside":
				setEditing(null)
				break
			case "resize":
				resizeHighlight(message)
				break
			case "mail":
				if (/^mailto:/i.test(message.href)) void Linking.openURL(message.href)
				break
			case "link":
				openLink({ href: message.href, text: message.text })
				break
			case "selection":
				selection.current = message.selection
				break
			case "translation":
				translationAction(message.action)
				break
			case "feed":
				feedAction(message.action)
				break
			case "contents":
				setContents(message.entries)
				setSection(-1)
				break
			case "section":
				setSection(message.index)
				break
		}
	}

	/**
	 * The line after the article: follow the site's feed (`POST /feeds`), as the web reader does.
	 * Followed, the line says so and stays; refused, it says why and offers it again.
	 */
	async function feedAction(action: FeedAction) {
		if (action === "posts") return router.push("/feed")
		if (!client || !feed || feed.state !== "offer") return
		setFeed({ ...feed, state: "busy", error: null })
		try {
			await client.feeds.follow(feed.url)
			setFeed((f) => f && { ...f, state: "following" })
		} catch (e) {
			setFeed((f) => f && { ...f, state: "offer", error: feedError(e) })
		}
	}

	function endAction(action: EndAction) {
		if (!article) return
		switch (action) {
			case "star":
				return void update({ starred: !article.starred })
			case "shortlist":
				if (!editions) return
				return void update({ shortlisted: !article.shortlisted })
			case "share":
				return void Share.share({ url: article.url, title: article.title ?? undefined })
			case "keep":
			case "unkeep":
				return setKept(action === "keep")
			case "finish":
				return void update({ finished: true })
			case "edition-note":
				return setEditionOpen(true)
			case "note-retry":
				return flushNote()
		}
	}

	/**
	 * Saves the selected passage as a highlight, by its place in the article's text (the page's
	 * offsets), so a passage across paragraphs needs no search. Without one (the menu came before
	 * the page's report), by the text the menu had.
	 */
	async function highlight(selectedText: string, { note = false } = {}) {
		if (!client || !article || saving) return
		const picked = selection.current
		const quote = picked?.exact ?? selectedText.trim()
		if (!quote) return
		setSaving(true)
		try {
			// With its place on the page, it is made here and sent when it can be, so highlighting
			// works without a connection. Without one, the server must find the quote.
			const created = picked
				? {
						highlight: queued({
							id: newHighlightId(),
							quote,
							note: null,
							color: "yellow",
							createdAt: new Date().toISOString(),
							article: {
								id: article.id,
								title: article.title,
								site: article.site,
								author: article.author,
								url: article.url,
							},
							prefix: picked.prefix,
							suffix: picked.suffix,
							start: picked.start,
							end: picked.end,
						}),
					}
				: await client.highlights.create(article.id, { quote })
			web.current?.injectJavaScript(
				"window.klipClearSelection && window.klipClearSelection(); true;",
			)
			if (!picked)
				setArticle((current) =>
					current
						? { ...current, highlights: [...current.highlights, created.highlight] }
						: current,
				)
			// Its card opens, as the web's toolbar does: a color, a note, or Ask, straight away.
			aiCards.close()
			setWriting(note ? created.highlight.id : null)
			setEditing(created.highlight.id)
			if (!picked) void reloadHighlights()
			reading.current?.engage()
		} catch (e) {
			Alert.alert(t("reader.failed.notHighlighted"), errorMessage(e))
		} finally {
			setSaving(false)
		}
	}

	/** Shows a highlight made here at once, and keeps it to send. */
	function queued(made: Highlight): Highlight {
		changeLocally({ kind: "highlight.create", articleId: id, shown: made })
		return made
	}

	// The API lists highlights in reading order; a new one was added at the end. Those still on
	// this phone show over the server's.
	async function reloadHighlights() {
		if (!client) return
		const details = await client.articles.get(id).catch(() => null)
		if (!details) return
		const highlights = overlay(details.highlights, getOutbox().entries(id))
		setArticle((current) => (current ? { ...current, highlights } : current))
	}

	function showHighlight(highlightId: string) {
		setNotesOpen(false)
		openAfterSheet.current = highlightId
		web.current?.injectJavaScript(
			`window.klipShow && window.klipShow(${JSON.stringify(highlightId)}); true;`,
		)
	}

	/** Scrolls to the passage an answer cites, and flashes it. */
	function cite(citation: AiCitation) {
		web.current?.injectJavaScript(
			`window.klipCite && window.klipCite(${citation.start}, ${citation.end}); true;`,
		)
	}

	/**
	 * Asks AI about the selected passage, by its place in the text on the page: the card where the
	 * reader chooses Explain, Define or a question. Without that place (the menu came before the
	 * page's report), nothing to ask about.
	 */
	function askAbout() {
		const picked = selection.current
		const version = versionId.current
		if (!picked || !version || !picked.exact.trim())
			return void showToast({ message: t("reader.toasts.selectAgain") })
		web.current?.injectJavaScript("window.klipClearSelection && window.klipClearSelection(); true;")
		setEditing(null)
		withConsent(() => {
			aiCards.start({ ...picked, versionId: version })
			reading.current?.engage()
		})
	}

	/** Asks AI about a highlight: the same card as a selection's, its thread tied to the highlight. */
	function askAboutHighlight(target: Highlight) {
		const version = versionId.current
		if (!version) return
		setEditing(null)
		withConsent(() => {
			aiCards.start({
				exact: target.quote,
				prefix: target.prefix ?? "",
				suffix: target.suffix ?? "",
				start: target.start,
				end: target.end,
				versionId: version,
				highlightId: target.id,
			})
			reading.current?.engage()
		})
	}

	/**
	 * Runs what sends a question to the AI once the account agreed to it: at once if it has, after
	 * the consent sheet's Continue if not (once the sheet is gone, so a sheet can follow it).
	 */
	function withConsent(run: () => void) {
		consentGate.request(ai.consented, run)
	}

	async function giveConsent() {
		setConsenting(true)
		try {
			await ai.consent()
			consentGate.given()
			setConsentOpen(false)
		} catch {
			setConsentFailed(true)
		} finally {
			setConsenting(false)
		}
	}

	/** Gone at once; the toast's Undo brings it back, as a highlight's does. */
	function deleteAnswer(
		threadId: string,
		{ message, lost } = {
			message: t("reader.toasts.answerDeleted"),
			lost: t("reader.toasts.answerLost"),
		},
	) {
		aiCards.remove(
			threadId,
			(restore) =>
				showToast({
					message,
					action: {
						label: t("common.actions.undo"),
						run: () => void restore().catch(() => showToast({ message: lost })),
					},
				}),
			() => showToast({ message: t("reader.toasts.deleteFailed") }),
		)
	}

	/** The brief: the kept one, or, asked for here, written now. */
	function openBrief() {
		// Turned off: the brief kept, to read, with nothing sent anywhere.
		if (!ai.asking) return setBriefOpen(true)
		withConsent(() => {
			setBriefOpen(true)
			if (!ai.brief.brief && !ai.brief.writing) void ai.brief.make()
		})
	}

	/** Shows a change to the highlights at once, and keeps it to send when the server can be reached. */
	function changeLocally(change: Change) {
		setArticle((current) =>
			current ? { ...current, highlights: applyChange(current.highlights, change) } : current,
		)
		queueChange(change)
	}

	function setHighlightColor(highlightId: string, color: HighlightColor) {
		changeLocally({ kind: "highlight.update", articleId: id, highlightId, change: { color } })
	}

	/** Its new ends, from the page's handles: from the place the server had, in the version shown. */
	function resizeHighlight(moved: Extract<PageMessage, { type: "resize" }>) {
		const version = versionId.current
		if (!version) return
		const { start, end, quote, previous } = moved
		changeLocally({
			kind: "highlight.resize",
			articleId: id,
			highlightId: moved.id,
			body: { versionId: version, start, end, quote, previous },
		})
	}

	async function saveHighlightNote(highlightId: string, highlightNote: string | null) {
		changeLocally({
			kind: "highlight.update",
			articleId: id,
			highlightId,
			change: { note: highlightNote },
		})
	}

	// Gone at once, with its note; the toast's Undo brings both back, as on the web. Offline too:
	// one the server never had is made again, any other restored.
	function deleteHighlight(target: Highlight) {
		setEditing(null)
		const unsent = getOutbox()
			.entries(id)
			.some(
				(e) =>
					e.state === "pending" &&
					e.change.kind === "highlight.create" &&
					e.change.shown.id === target.id,
			)
		changeLocally({ kind: "highlight.delete", articleId: id, highlightId: target.id })
		showToast(
			{
				message: target.note
					? t("reader.highlightUndo.deletedWithNote")
					: t("reader.highlightUndo.deleted"),
				action: {
					label: t("common.actions.undo"),
					run: () =>
						changeLocally(
							unsent
								? { kind: "highlight.create", articleId: id, shown: target }
								: {
										kind: "highlight.restore",
										articleId: id,
										highlightId: target.id,
										shown: target,
									},
						),
				},
			},
			target.note ? NOTE_UNDO_MS : TOAST_MS,
		)
	}

	// The library's own reader links open here; other web links, their card. Going to another
	// article leaves this one, as on the web: it finishes now if the end block says leaving does,
	// and shows it finished when the reader comes back to it.
	function openLink(tapped: TappedLink) {
		const own = new RegExp(`^${escapeRegExp(apiUrl)}/read/([0-9a-f-]{36})`).exec(tapped.href)
		if (!own) return setLink(tapped)
		if (armed.current) {
			finishIfArmed()
			setArticle((a) => a && { ...a, finished: true, location: "archive" })
		}
		router.push({ pathname: "/read/[id]", params: { id: own[1]! } })
	}

	// The page never leaves. Taps on links reach `openLink` through the page's script; this
	// catches the other ways to follow one (the long-press preview's Open).
	function onNavigate(request: ShouldStartLoadRequest): boolean {
		// The page itself, and its own anchors (footnotes).
		if (page && request.url.startsWith(page.uri)) return true
		if (!request.isTopFrame) return request.url.startsWith("https:")
		if (/^https?:/.test(request.url)) openLink({ href: request.url, text: "" })
		return false
	}

	const linkStatus = new Map(article?.noteLinks.to.map((l) => [l.id, l.status]))
	const linking: NoteLinking = {
		// A link just added isn't in the details yet: its target was picked from the library.
		status: (target) => linkStatus.get(target) ?? "ok",
		open: (target) => {
			openAfterClose.current = target
			if (notesOpen) {
				setNotesOpen(false)
				flushNote()
			} else setEditing(null)
		},
		search: searchLinks,
		recent: recentLinks,
		articleId: id,
	}

	// What the ⋯ offers for the article as it is (in the trash, failed, ready).
	const can = article ? readerActions(article) : new Set<ReaderAction>()
	// Translate it, or put its original language back.
	const translateMenu = translationMenu(translation)

	return (
		<View style={[styles.screen, { backgroundColor: colors.bg }]}>
			<Stack.Screen options={{ title: "", headerTransparent: true, headerShown: showControls }} />
			{article && showControls ? (
				// Native bar buttons: Read Aloud, Notes, and the rest under More. Mounted only while they
				// show: the toolbar turns the header on.
				<Stack.Toolbar placement="right">
					{page && listen.available ? (
						<Stack.Toolbar.Button
							icon="headphones"
							accessibilityLabel={
								listen.status ? t("reader.menu.stopReadingAloud") : t("reader.menu.readAloud")
							}
							tintColor={colors.accent}
							onPress={() => (listen.status ? listen.close() : void listen.start())}
						/>
					) : null}
					{page && ai.enabled && !original && (briefShown || chatShown) ? (
						<Stack.Toolbar.Menu
							icon="sparkles"
							accessibilityLabel={t("reader.menu.askAi")}
							tintColor={colors.accent}
						>
							{briefShown ? (
								<Stack.Toolbar.MenuAction icon="list.bullet.rectangle.portrait" onPress={openBrief}>
									{t("reader.menu.sumUp")}
								</Stack.Toolbar.MenuAction>
							) : null}
							{chatShown ? (
								<Stack.Toolbar.MenuAction
									icon="bubble.left.and.text.bubble.right"
									onPress={() =>
										ai.asking ? withConsent(() => setChatOpen(true)) : setChatOpen(true)
									}
								>
									{t("reader.menu.chat")}
								</Stack.Toolbar.MenuAction>
							) : null}
						</Stack.Toolbar.Menu>
					) : null}
					{article.status === "ready" ? (
						<Stack.Toolbar.Button
							icon="note.text"
							accessibilityLabel={t("reader.menu.notes")}
							tintColor={colors.accent}
							onPress={() => {
								// Out of the post-it first: the sheet holds the same note.
								web.current?.injectJavaScript("document.activeElement?.blur(); true;")
								setNotesOpen(true)
							}}
						/>
					) : null}
					<Stack.Toolbar.Menu
						icon="ellipsis.circle"
						accessibilityLabel={t("common.actions.more")}
						tintColor={colors.accent}
					>
						{page && contents.length ? (
							<Stack.Toolbar.Menu inline>
								<Stack.Toolbar.MenuAction
									icon="list.bullet.indent"
									onPress={() => setContentsOpen(true)}
								>
									{t("reader.menu.contents")}
								</Stack.Toolbar.MenuAction>
							</Stack.Toolbar.Menu>
						) : null}
						{/* What it is: as the card's menu, in the same order. In the trash, only Restore. */}
						<Stack.Toolbar.Menu inline>
							<Stack.Toolbar.MenuAction
								icon="arrow.uturn.backward"
								hidden={!can.has("restore")}
								onPress={() => void restore()}
							>
								{t("reader.menu.restore")}
							</Stack.Toolbar.MenuAction>
							<Stack.Toolbar.MenuAction
								icon="arrow.clockwise"
								hidden={!can.has("retry")}
								onPress={() => void retry()}
							>
								{t("common.actions.retry")}
							</Stack.Toolbar.MenuAction>
							<Stack.Toolbar.MenuAction
								icon={article.starred ? "star.slash" : "star"}
								hidden={!can.has("star")}
								onPress={() => update({ starred: !article.starred })}
							>
								{article.starred ? t("reader.menu.unstar") : t("reader.menu.star")}
							</Stack.Toolbar.MenuAction>
							<Stack.Toolbar.MenuAction
								icon={article.location === "archive" ? "tray.and.arrow.up" : "archivebox"}
								hidden={!can.has("archive")}
								onPress={() =>
									update({ location: article.location === "archive" ? "inbox" : "archive" })
								}
							>
								{article.location === "archive"
									? t("reader.menu.moveToInbox")
									: t("common.actions.archive")}
							</Stack.Toolbar.MenuAction>
							<Stack.Toolbar.MenuAction
								icon="checkmark.circle"
								hidden={!can.has("finish")}
								onPress={() => update({ finished: true })}
							>
								{t("reader.menu.finish")}
							</Stack.Toolbar.MenuAction>
							<Stack.Toolbar.MenuAction
								icon="eye.slash"
								hidden={!can.has("unread")}
								onPress={() => update({ finished: false })}
							>
								{t("reader.menu.unread")}
							</Stack.Toolbar.MenuAction>
						</Stack.Toolbar.Menu>
						<Stack.Toolbar.Menu inline>
							<Stack.Toolbar.MenuAction
								icon="newspaper"
								hidden={!can.has("shortlist") || !editions}
								onPress={() => update({ shortlisted: !article.shortlisted })}
							>
								{article.shortlisted ? t("reader.menu.unshortlist") : t("reader.menu.shortlist")}
							</Stack.Toolbar.MenuAction>
							<Stack.Toolbar.MenuAction
								icon="tag"
								hidden={!can.has("tags")}
								onPress={() => tags.open([article])}
							>
								{t("reader.menu.tags")}
							</Stack.Toolbar.MenuAction>
							<Stack.Toolbar.MenuAction
								icon="pencil"
								hidden={!can.has("rename")}
								onPress={() => askTitle(article, (title) => void rename(title))}
							>
								{t("common.actions.renameMore")}
							</Stack.Toolbar.MenuAction>
						</Stack.Toolbar.Menu>
						<Stack.Toolbar.Menu inline>
							{page && !original && translateMenu ? (
								<Stack.Toolbar.MenuAction
									icon="translate"
									onPress={() =>
										translateMenu.action === "translate"
											? void translate()
											: void originalLanguage()
									}
								>
									{translateMenu.label}
								</Stack.Toolbar.MenuAction>
							) : null}
							{page ? (
								<Stack.Toolbar.MenuAction
									icon="textformat.size"
									onPress={() => setAppearanceOpen(true)}
								>
									{t("reader.menu.appearance")}
								</Stack.Toolbar.MenuAction>
							) : null}
							{listen.available ? (
								<Stack.Toolbar.MenuAction icon="waveform" onPress={() => router.push("/voices")}>
									{t("reader.menu.voices")}
								</Stack.Toolbar.MenuAction>
							) : null}
						</Stack.Toolbar.Menu>
						<Stack.Toolbar.Menu inline>
							<Stack.Toolbar.MenuAction
								icon="safari"
								// Web pages open in the phone's browser, never inside the app.
								onPress={() => void Linking.openURL(article.url)}
							>
								{t("reader.menu.openOriginal")}
							</Stack.Toolbar.MenuAction>
							<Stack.Toolbar.MenuAction icon="link" onPress={() => void copyText(article.url)}>
								{t("reader.menu.copyLink")}
							</Stack.Toolbar.MenuAction>
							<Stack.Toolbar.MenuAction
								icon="text.bubble"
								hidden={!article.via?.some((via) => via.restorable)}
								onPress={() => void readPost()}
							>
								{t("reader.menu.readPost")}
							</Stack.Toolbar.MenuAction>
							<Stack.Toolbar.MenuAction
								icon="square.and.arrow.up"
								// The original's address, with its title for apps that show one.
								onPress={() =>
									void Share.share({ url: article.url, title: article.title ?? undefined })
								}
							>
								{t("common.actions.share")}
							</Stack.Toolbar.MenuAction>
						</Stack.Toolbar.Menu>
						<Stack.Toolbar.Menu inline>
							<Stack.Toolbar.MenuAction
								icon="trash"
								destructive
								onPress={() => (can.has("purge") ? purge() : void trash())}
							>
								{can.has("purge") ? t("common.actions.deleteForever") : t("common.actions.delete")}
							</Stack.Toolbar.MenuAction>
						</Stack.Toolbar.Menu>
					</Stack.Toolbar.Menu>
				</Stack.Toolbar>
			) : null}
			{page ? (
				<WebView
					ref={web}
					source={{ uri: page.uri }}
					allowingReadAccessToURL={page.folder}
					allowFileAccess
					originWhitelist={["*"]}
					onShouldStartLoadWithRequest={onNavigate}
					onMessage={onMessage}
					// Custom items replace the system's menu, so Copy, Look Up and Share are ours too.
					// While the post-it is written in, the system's menu (Paste, Select All); ours replace it.
					menuItems={
						noteFocused
							? undefined
							: original
								? // The original text is to read: no highlighting, notes or AI.
									[
										{ label: t("reader.selection.copy"), key: "copy" },
										...(canLookUp ? [{ label: t("reader.selection.lookUp"), key: "lookup" }] : []),
										{ label: t("common.actions.share"), key: "share" },
									]
								: [
										// Highlight, Copy and Ask (none with AI off) first; iOS pages the rest as they fit.
										{ label: t("reader.selection.highlight"), key: "highlight" },
										{ label: t("reader.selection.copy"), key: "copy" },
										...(ai.asking ? [{ label: t("reader.selection.ask"), key: "ask" }] : []),
										{ label: t("reader.selection.addNote"), key: "note" },
										...(canLookUp ? [{ label: t("reader.selection.lookUp"), key: "lookup" }] : []),
										{ label: t("common.actions.share"), key: "share" },
									]
					}
					onCustomMenuSelection={(event) => {
						const { key, selectedText } = event.nativeEvent
						if (key === "highlight") void highlight(selectedText)
						else if (key === "note") void highlight(selectedText, { note: true })
						else if (key === "copy") void copyText(selectedText)
						else if (key === "lookup") void lookUp(selectedText.trim())
						else if (key === "share") void Share.share({ message: selectedText.trim() })
						else if (key === "ask") askAbout()
					}}
					onLoadEnd={() => {
						loaded.current = true
						web.current?.injectJavaScript(
							`window.klipTranslation && window.klipTranslation(${JSON.stringify(barHtml)}); true;`,
						)
						web.current?.injectJavaScript(
							`window.klipFeed && window.klipFeed(${JSON.stringify(feedHtml)}); true;`,
						)
						if (endJson)
							web.current?.injectJavaScript(`window.klipEnd && window.klipEnd(${endJson}); true;`)
						if (noteJson)
							web.current?.injectJavaScript(
								`window.klipNote && window.klipNote(${noteJson}); true;`,
							)
						// Once: the card of the highlight the reader was opened at.
						if (openAt && !cardOpened.current) {
							cardOpened.current = true
							setEditing(openAt)
						}
						// Once: the notes sheet, opened from Home to write the note.
						if (openNotes && !notesOpened.current) {
							notesOpened.current = true
							setNotesOpen(true)
						}
						for (const [asset, name] of images.current) showImage(asset, name)
						// After a reload the page paints what it was written with: repaint what is current.
						if (painted)
							web.current?.injectJavaScript(
								`window.klipHighlights && window.klipHighlights(${painted}); true;`,
							)
						web.current?.injectJavaScript(
							`window.klipThreads && window.klipThreads(${threadsJson}); true;`,
						)
					}}
					// iOS ends a web page's process when it needs the memory (reading aloud, in the
					// background): the page would stay blank. Load it again.
					onContentProcessDidTerminate={() => {
						loaded.current = false
						web.current?.reload()
					}}
					dataDetectorTypes="none"
					style={{ backgroundColor: colors.bg }}
				/>
			) : (
				<View style={styles.center}>
					{retrying ? (
						<>
							<ActivityIndicator color={colors.mutedFg} />
							<Text style={[styles.message, { color: colors.mutedFg }]}>
								{t("reader.status.tryingAgain")}
							</Text>
						</>
					) : error || (article && article.status !== "ready") ? (
						<>
							<Text style={[styles.message, { color: colors.mutedFg }]}>
								{error ?? statusMessage(article!)}
							</Text>
							{!error && article?.status === "failed" ? (
								<Pressable
									accessibilityRole="button"
									onPress={() => void retry()}
									hitSlop={8}
									style={({ pressed }) => pressed && styles.pressed}
								>
									<Text style={[styles.action, { color: colors.accent }]}>
										{t("common.actions.retry")}
									</Text>
								</Pressable>
							) : null}
						</>
					) : (
						<ActivityIndicator color={colors.mutedFg} />
					)}
				</View>
			)}
			<LinkArticleSheet
				visible={pickingNoteLink}
				onClose={() => {
					setPickingNoteLink(false)
					// Back to the post-it, with what was typed.
					web.current?.injectJavaScript("window.klipNoteLink && window.klipNoteLink(null); true;")
				}}
				onPick={(picked) => {
					setPickingNoteLink(false)
					const linked = JSON.stringify({ id: picked.id, title: picked.title ?? picked.url })
					web.current?.injectJavaScript(
						`window.klipNoteLink && window.klipNoteLink(${linked}); true;`,
					)
				}}
				onDismissed={() => {}}
				search={searchLinks}
				recent={recentLinks}
				exclude={id}
				colors={colors}
			/>
			{article ? (
				<NotesSheet
					visible={notesOpen}
					article={{
						title: article.title || hostOf(article.url),
						byline: bylineOf(article),
						description: article.description,
					}}
					dictate={dictateNote}
					onDictate={() => {
						if (listen.status?.kind === "speech" && listen.status.state === "playing")
							listen.playPause()
					}}
					onClose={() => {
						setNotesOpen(false)
						flushNote()
					}}
					onDismiss={() => {
						setDictateNote(false)
						flushNote()
						if (openAfterSheet.current) setEditing(openAfterSheet.current)
						openAfterSheet.current = null
						openPending()
					}}
					note={{
						value: note,
						status: noteStatus,
						waiting: noteWaiting,
						onChange: (text) => {
							setNote(text)
							noteSave.current?.change(text)
						},
						onFlush: flushNote,
					}}
					highlights={article.highlights}
					onSelect={showHighlight}
					linking={linking}
					backlinks={article.noteLinks.from}
					colors={colors}
				/>
			) : null}
			{article && ai.enabled ? (
				<BriefSheet
					visible={briefOpen}
					title={article.title || hostOf(article.url)}
					brief={ai.brief}
					allowance={ai.allowance}
					onCite={(citation) => {
						// Its offsets are into the text the brief read: the page's, unless it changed since.
						if (ai.brief.brief && ai.brief.brief.versionId !== versionId.current)
							return void showToast({
								message: t("reader.toasts.otherVersion"),
							})
						citeAfterSheet.current = citation
						setBriefOpen(false)
					}}
					onCopy={(text) => {
						void copyText(text)
						showToast({ message: t("reader.toasts.briefCopied") })
					}}
					onClose={() => setBriefOpen(false)}
					onDismiss={() => {
						const citation = citeAfterSheet.current
						citeAfterSheet.current = null
						if (citation) cite(citation)
					}}
					colors={colors}
				/>
			) : null}
			{article && ai.enabled ? (
				<ChatSheet
					visible={chatOpen}
					title={article.title || hostOf(article.url)}
					chat={chatCard}
					written={aiCards.written}
					allowance={ai.allowance}
					canCite={chatCard?.versionId === versionId.current}
					onAsk={
						ai.asking
							? (question) => versionId.current && aiCards.chat(question, versionId.current)
							: undefined
					}
					onRetry={ai.asking ? () => chatCard && aiCards.retry(chatCard.id) : undefined}
					onClear={() =>
						chatCard &&
						deleteAnswer(chatCard.id, {
							message: t("reader.toasts.chatCleared"),
							lost: t("reader.toasts.chatLost"),
						})
					}
					onCopy={(answer) => {
						void copyText(answer)
						showToast({ message: t("reader.toasts.answerCopied") })
					}}
					onCite={(citation) => {
						citeAfterSheet.current = citation
						setChatOpen(false)
					}}
					onClose={() => setChatOpen(false)}
					onDismiss={() => {
						const citation = citeAfterSheet.current
						citeAfterSheet.current = null
						if (citation) cite(citation)
					}}
					colors={colors}
				/>
			) : null}
			{article ? (
				<ContentsSheet
					visible={contentsOpen}
					title={article.title || hostOf(article.url)}
					entries={contents}
					current={section}
					onSelect={(index) => {
						setContentsOpen(false)
						web.current?.injectJavaScript(
							`window.klipSection && window.klipSection(${index}); true;`,
						)
					}}
					onClose={() => setContentsOpen(false)}
					colors={colors}
				/>
			) : null}
			{article ? (
				<EditionNoteSheet
					visible={editionOpen}
					onClose={() => {
						setEditionOpen(false)
						flushEditionNote()
					}}
					onDismiss={flushEditionNote}
					note={{
						value: editionNote,
						status: editionStatus,
						onChange: (text) => {
							setEditionNote(text)
							editionSave.current?.change(text)
						},
						onFlush: flushEditionNote,
					}}
					privateNote={note}
					colors={colors}
				/>
			) : null}
			{page ? (
				// The page runs under the status bar too: it fades out below the clock.
				<View
					pointerEvents="none"
					style={[
						styles.statusBar,
						{
							height: insets.top + 12,
							experimental_backgroundImage: `linear-gradient(to bottom, ${colors.bg} ${insets.top}px, ${colors.bg}00)`,
						},
					]}
				/>
			) : null}
			{page && article && !listen.status ? (
				<ReaderStatus
					title={article.title || hostOf(article.url)}
					section={contents[section]?.text ?? null}
					minutesLeft={minutes}
					line={line}
					colors={colors}
				/>
			) : null}
			{listen.status ? (
				<ListenBar
					status={listen.status}
					speed={listen.speed}
					onPlayPause={listen.playPause}
					onSkip={listen.skip}
					onSpeed={listen.cycleSpeed}
					onClose={listen.close}
					onNote={
						note.trim()
							? undefined
							: (spoken) => {
									listen.close()
									setDictateNote(spoken)
									setNotesOpen(true)
								}
					}
					speak={dictation !== null}
					colors={colors}
				/>
			) : null}
			{tags.sheet}
			{shares.sheet}
			<AppearanceSheet
				visible={appearanceOpen}
				type={type}
				onChange={changeType}
				scheme={scheme}
				onScheme={changeScheme}
				onClose={() => setAppearanceOpen(false)}
				colors={colors}
			/>
			<LinkCard
				link={link}
				client={client}
				onClose={() => setLink(null)}
				onRead={(articleId) => {
					setLink(null)
					router.push({ pathname: "/read/[id]", params: { id: articleId } })
				}}
				colors={colors}
			/>
			<HighlightCard
				highlight={editingHighlight}
				onClose={() => setEditing(null)}
				onCover={(points) => setCovered(Math.round(points))}
				onColor={(color) => editing && setHighlightColor(editing, color)}
				saveNote={saveHighlightNote}
				onCopy={() => {
					if (editingHighlight) void copyText(editingHighlight.quote)
					setEditing(null)
				}}
				onShare={() => {
					// The article's own author when the server sent none (an older one, or kept offline).
					if (editingHighlight)
						shares.open(editingHighlight, {
							...editingHighlight.article,
							author: editingHighlight.article.author ?? article?.author ?? null,
						})
					setEditing(null)
				}}
				onDelete={() => editingHighlight && deleteHighlight(editingHighlight)}
				onAsk={
					ai.asking ? () => editingHighlight && askAboutHighlight(editingHighlight) : undefined
				}
				onDismissed={() => {
					setWriting(null)
					openPending()
				}}
				writeNote={writing !== null && writing === editing}
				linking={linking}
				colors={colors}
			/>
			{ai.enabled ? (
				<AiConsentSheet
					visible={consentOpen}
					busy={consenting}
					failed={consentFailed}
					privacyUrl={`${apiUrl}/privacy`}
					onContinue={() => void giveConsent()}
					onClose={() => setConsentOpen(false)}
					onDismiss={consentGate.dismissed}
					colors={colors}
				/>
			) : null}
			{ai.enabled ? (
				<AiCard
					card={openCard}
					written={aiCards.written}
					allowance={ai.allowance}
					canCite={openCard?.versionId === versionId.current}
					onClose={aiCards.close}
					onSend={
						ai.asking
							? (question) => openCard && withConsent(() => aiCards.send(openCard.id, question))
							: undefined
					}
					onChoose={
						ai.asking
							? (action) => openCard && withConsent(() => aiCards.choose(openCard.id, action))
							: undefined
					}
					onRetry={
						ai.asking ? () => openCard && withConsent(() => aiCards.retry(openCard.id)) : undefined
					}
					onDelete={() => openCard && deleteAnswer(openCard.id)}
					onCopy={(answer) => {
						void copyText(answer)
						showToast({ message: t("reader.toasts.answerCopied") })
					}}
					onCite={cite}
					onCover={(points) => setCovered(Math.round(points))}
					colors={colors}
				/>
			) : null}
		</View>
	)
}

/** The site and author, and the reading time apart, so a one-line byline cuts the site first. */
function bylineOf(a: ArticleDetails): Meta {
	return {
		source: [a.site ?? hostOf(a.url), a.author].filter(Boolean).join(" · "),
		time: a.readingMinutes ? t("reader.html.minutes", { count: a.readingMinutes }) : null,
	}
}

function statusMessage(a: ArticleDetails): string {
	if (a.status === "failed") return t("reader.status.failed")
	return t("reader.status.saving")
}

function hostOf(url: string): string {
	try {
		return new URL(url).host
	} catch {
		return url
	}
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// How long the reader waits for an article's topics, and its translation, before opening without
// them.
const TOPICS_WAIT_MS = 1500

// How often the reader asks whether a translation on its way is done.
const TRANSLATION_POLL_MS = 4000

const NO_LANGUAGES: TranslationLanguages = { never: [], always: [] }

// The navigation bar's height below the status bar (portrait).
const NAV_BAR = 44

const styles = StyleSheet.create({
	screen: { flex: 1 },
	statusBar: { position: "absolute", top: 0, left: 0, right: 0 },
	center: { flex: 1, alignItems: "center", justifyContent: "center", gap: 16, padding: 32 },
	message: { fontSize: 16, lineHeight: 22, textAlign: "center" },
	action: { fontSize: 17, fontWeight: "600" },
	pressed: { opacity: 0.6 },
})
