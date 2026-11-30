import { t, errorMessage } from "./i18n"
import type { FeedLine } from "./reader-html"

/** The line after the article (`feedOfferHtml`), with the feed it follows and its article. */
export type FeedOffer = FeedLine & { url: string; articleId: string }

/**
 * The line once an article loads, from `feedOffer` in its details (null offline or without one).
 * Followed from here, it keeps saying so when the same article loads again (translated, its
 * original, read again), as the web's does: the server no longer offers a feed the user follows.
 */
export function feedAfterLoad(
	current: FeedOffer | null,
	articleId: string,
	offer: string | null,
	site: string,
): FeedOffer | null {
	if (current?.articleId === articleId && current.state === "following") return current
	return offer ? { articleId, url: offer, site, state: "offer", error: null } : null
}

/** Why following the site's feed failed, in the web's words for it. */
export function feedError(e: unknown): string {
	switch ((e as { code?: unknown } | null)?.code) {
		case "not_feed":
			return t("reader.html.feedErrors.not_feed")
		case "fetch_failed":
			return t("reader.html.feedErrors.fetch_failed")
		case "limit_reached":
			return t("reader.html.feedErrors.limit_reached")
		default:
			return errorMessage(e)
	}
}
