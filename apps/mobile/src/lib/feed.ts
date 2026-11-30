import type { FeedPage } from "@klipstack/sdk"
import { t } from "./i18n"

/**
 * The Feed screen's page with one site's next posts (`GET /feed?feed=<id>&cursor=…`) after its
 * own: a post already shown is not shown twice, and a page without the site ends its posts.
 */
export function withMore(page: FeedPage, feedId: string, next: FeedPage): FeedPage {
	const more = next.feeds.find((f) => f.id === feedId)
	return {
		...page,
		feeds: page.feeds.map((f) => {
			if (f.id !== feedId) return f
			const shown = new Set(f.items.map((p) => p.id))
			return {
				...f,
				items: [...f.items, ...(more?.items ?? []).filter((p) => !shown.has(p.id))],
				nextCursor: more?.nextCursor ?? null,
			}
		}),
	}
}

/**
 * The page fetched again on a return to the screen, keeping the posts Show More added past its
 * first ones, and where to go on from them, so a site does not shrink back to its first page.
 */
export function withFresh(page: FeedPage | null, fresh: FeedPage): FeedPage {
	if (!page) return fresh
	return {
		...fresh,
		feeds: fresh.feeds.map((f) => {
			const shown = page.feeds.find((s) => s.id === f.id)
			if (!shown || shown.items.length <= f.items.length) return f
			const listed = new Set(f.items.map((p) => p.id))
			return {
				...f,
				items: [...f.items, ...shown.items.filter((p) => !listed.has(p.id))],
				nextCursor: shown.nextCursor,
			}
		}),
	}
}

/** Nothing on the page is new: every post was seen or saved. */
export function caughtUp(page: FeedPage): boolean {
	return page.feeds.every((f) => f.items.every((p) => !p.new || p.savedArticleId))
}

/** The page with a post saved as `articleId`: no longer new, and read in the library from now on. */
export function withSaved(page: FeedPage, itemId: string, articleId: string): FeedPage {
	return {
		...page,
		feeds: page.feeds.map((f) =>
			f.items.some((p) => p.id === itemId)
				? {
						...f,
						items: f.items.map((p) =>
							p.id === itemId ? { ...p, savedArticleId: articleId, new: false } : p,
						),
					}
				: f,
		),
	}
}

type SaveAnswer = {
	saved: { itemId: string; articleId: string }[]
	notFound: string[]
	notSaved: { itemId: string; code: string; message: string }[]
}

/**
 * The article a post was saved as (`POST /feed/items/save`, a batch of one). A refusal is thrown
 * with its code, so `errorMessage` says it in the app's language where it can.
 */
export function savedArticle(answer: SaveAnswer, itemId: string): string {
	const saved = answer.saved.find((s) => s.itemId === itemId)
	if (saved) return saved.articleId
	const refused = answer.notSaved.find((s) => s.itemId === itemId)
	throw Object.assign(new Error(refused?.message ?? t("common.errors.notFound")), {
		code: refused?.code ?? "not_found",
	})
}
