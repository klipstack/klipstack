import type {
	articleHtml,
	articleMarkdown,
	articleTopics,
	countArticles,
	getArticle,
	listArticles,
	lookupArticles,
	previewLink,
	searchArticles,
} from "@klipstack/api-contract"
import { topicModels } from "~/lib/ai.server"
import { feedsOn, hasFeature } from "~/lib/features.server"
import { parse } from "~/lib/note-links"
import { rateLimit } from "~/lib/rate-limit.server"
import { appOrigin, articleSummary, readerUrl } from "~/services/article-summary.server"
import {
	countFilters,
	findSavedByUrls,
	getDocument,
	getDocumentForReader,
	listDocuments,
} from "~/services/documents.server"
import { buildDocumentExport, documentMarkdown } from "~/services/export.server"
import { feedToOffer } from "~/services/feeds.server"
import { sharedHighlightIds } from "~/services/highlight-shares.server"
import { listDocumentHighlights } from "~/services/highlights.server"
import { type NumberedImages, numberImages } from "~/services/images"
import { storedSizes } from "~/services/images.server"
import { getLinkPreview, PREVIEW_LIMIT, previewableUrl } from "~/services/link-preview.server"
import {
	type ContentLink,
	linkTargetDetails,
	listBacklinks,
	listContentLinks,
} from "~/services/links.server"
import { searchDocuments } from "~/services/search.server"
import { readerTopics, topicAsked } from "~/services/topics.server"
import { originalVersion } from "~/services/translation.server"
import { articleCursor } from "../cursors.server"
import { ApiError, notFound, rateLimited } from "../errors.server"
import type { Handler } from "../handler.server"
import { articleRef, highlightShape } from "./shapes.server"

export const NO_ARTICLE = "No article with that id in the library."

export const NO_TOPIC = "No topic with that id: see GET /topics. Topics may be off."

export const list: Handler<typeof listArticles> = async ({ userId, query }) => {
	const topic = query.topic ? await topicAsked(userId, query.topic) : null
	if (query.topic && !topic) throw notFound(NO_TOPIC)
	const page = await listDocuments({
		userId,
		view: query.view,
		filter: query.filter ?? null,
		sort: query.sort,
		limit: query.limit,
		cursor: articleCursor(query.cursor),
		topic,
	})
	return { items: page.items.map(articleSummary), nextCursor: page.nextCursor }
}

/** The web's filter chips count the same way (routes/library.tsx). */
export const counts: Handler<typeof countArticles> = async ({ userId, query }) => {
	const topic = query.topic ? await topicAsked(userId, query.topic) : null
	if (query.topic && !topic) throw notFound(NO_TOPIC)
	return { counts: await countFilters(userId, query.view, topic) }
}

export const search: Handler<typeof searchArticles> = async ({ userId, query }) => {
	// No time zone comes with a token: the date operators count days in UTC.
	const { items, nextOffset, ignored } = await searchDocuments({
		userId,
		q: query.q,
		limit: query.limit,
		offset: query.offset,
	})
	return { items: items.map(articleSummary), nextOffset, ignored }
}

export const lookup: Handler<typeof lookupArticles> = async ({ userId, body }) => {
	const urls = [...new Set(body.urls)]
	const saved = await findSavedByUrls(userId, urls)
	return { items: urls.map((url) => ({ url, id: saved.get(url) ?? null })) }
}

const contentLink = (l: ContentLink) => ({
	id: l.documentId,
	title: l.title,
	url: l.sourceUrl,
	readerUrl: readerUrl(l.documentId),
})

const NO_IMAGES: NumberedImages = { html: "", images: [], notStored: 0 }

/** The reader's link card (`/api/link-preview`), sharing its limit and cache. */
export const preview: Handler<typeof previewLink> = async ({ userId, query }) => {
	const url = previewableUrl(query.url)
	if (!url) throw ApiError.of("invalid_url", "Only http and https URLs without credentials.")
	const limited = rateLimit(`link-preview:${userId}`, PREVIEW_LIMIT.limit, PREVIEW_LIMIT.windowMs)
	if (!limited.ok) throw rateLimited(limited.retryAfterSeconds)
	return { preview: await getLinkPreview(url.href) }
}

export const get: Handler<typeof getArticle> = async ({ userId, params }) => {
	const found = await getDocumentForReader(userId, params.id)
	if (!found) throw notFound(NO_ARTICLE)
	const { document: doc, version } = found
	const numbered = version ? numberImages(version.html, appOrigin, { label: false }) : NO_IMAGES
	const [highlights, sizes, backlinks, contentLinks, feedOffer] = await Promise.all([
		listDocumentHighlights(userId, doc.id),
		storedSizes(userId, numbered),
		listBacklinks(userId, doc.id),
		listContentLinks(userId, doc.id),
		// As the web reader's: with feeds on, for an article there is a version of to read.
		version && (await feedsOn(userId)) ? feedToOffer(userId, doc) : null,
	])
	const article = articleRef(doc)
	const shared = await sharedHighlightIds(
		userId,
		highlights.map((h) => h.id),
	)

	// Links in the article's note and its highlights' notes, in reading order.
	const links: Array<{
		id: string
		title: string
		highlight: { id: string; quote: string } | null
	}> = []
	for (const source of [{ id: null, exact: null, note: doc.note }, ...highlights]) {
		if (!source.note) continue
		const highlight = source.id ? { id: source.id, quote: source.exact ?? "" } : null
		for (const segment of parse(source.note).flat())
			if (segment.kind === "link") links.push({ id: segment.id, title: segment.title, highlight })
	}
	const targets = await linkTargetDetails(
		userId,
		links.map((l) => l.id),
	)

	return {
		...articleSummary(doc),
		note: doc.note,
		noteUpdatedAt: doc.noteUpdatedAt?.toISOString() ?? null,
		editionNote: doc.editionNote,
		position: doc.readingPosition,
		readingCycle: doc.readingCycle,
		language: doc.language,
		highlights: highlights.map((h) => highlightShape({ ...h, shared: shared.has(h.id) }, article)),
		noteLinks: {
			to: links.map((l) => ({
				id: l.id,
				title: l.title,
				status: targets[l.id]?.status ?? "missing",
				url: targets[l.id]?.url ?? null,
				readerUrl: readerUrl(l.id),
				highlight: l.highlight,
			})),
			from: backlinks.map((b) => ({
				id: b.documentId,
				title: b.title,
				url: b.sourceUrl,
				readerUrl: readerUrl(b.documentId),
				highlight: b.highlightId ? { id: b.highlightId, quote: b.exact } : null,
			})),
		},
		contentLinks: {
			to: contentLinks.to.map(contentLink),
			from: contentLinks.from.map(contentLink),
		},
		via: found.via.map((via) => ({
			...via,
			publishedAt: via.publishedAt?.toISOString() ?? null,
		})),
		feedOffer,
		images: numbered.images.map((image) => {
			const size = sizes.get(image.assetId)
			return {
				number: image.number,
				id: image.assetId,
				alt: image.alt,
				caption: image.caption,
				width: size?.width ?? null,
				height: size?.height ?? null,
				bytes: size?.bytes ?? null,
				url: `${appOrigin}/assets/${image.assetId}`,
				downloadUrl: `${appOrigin}/api/v1/assets/${image.assetId}`,
			}
		}),
		notStoredImages: numbered.notStored,
		imagesPending: version ? !version.imagesDone : false,
	}
}

export const markdown: Handler<typeof articleMarkdown> = async ({ userId, params, query }) => {
	let extracted = false
	const doc = await buildDocumentExport(userId, params.id, (version) => {
		extracted = true
		// Stored images link to their copies (absolute, so the file works anywhere); `original`
		// leaves the site's URLs, which the Markdown converter prefers.
		return query.images === "stored"
			? numberImages(version.html, appOrigin, { label: false }).html
			: version.html
	})
	if (!doc) throw notFound(NO_ARTICLE)
	if (!extracted) throw ApiError.of("not_ready", "The article text is not available yet.")
	// Note links point at the reader, absolute for the same reason.
	return documentMarkdown(doc, readerUrl)
}

/** The stored HTML, as the web reader shows it: highlight offsets index its text. */
export const html: Handler<typeof articleHtml> = async ({ userId, params, query }) => {
	const found = await getDocumentForReader(userId, params.id)
	if (!found) throw notFound(NO_ARTICLE)
	if (!found.version) throw ApiError.of("not_ready", "The article text is not available yet.")
	const { originalVersionId } = found.document
	const version =
		query.original && originalVersionId
			? await originalVersion(found.document.id, originalVersionId)
			: found.version
	if (!version) throw ApiError.of("not_ready", "The article text is not available yet.")
	return { versionId: version.id, html: version.html }
}

/** The reader's topics and shelf, as the web reader shows them: only with the feature and models. */
export const topics: Handler<typeof articleTopics> = async ({ userId, params }) => {
	const doc = await getDocument(userId, params.id)
	if (!doc) throw notFound(NO_ARTICLE)
	// Like the reader, for an article with text to read (a new capture may be on its way).
	if (!doc.currentVersionId || !topicModels.available || !(await hasFeature(userId, "topics")))
		return { topics: [], shelf: null }
	const { topics, shelf } = await readerTopics(userId, doc.id)
	return {
		topics,
		shelf: shelf && {
			topic: shelf.topic,
			unread: shelf.unread,
			items: shelf.items.map((item) => ({
				id: item.id,
				title: item.title,
				siteName: item.siteName,
				url: item.sourceUrl,
				readingMinutes: item.readingMinutes,
				readerUrl: readerUrl(item.id),
			})),
		},
	}
}
