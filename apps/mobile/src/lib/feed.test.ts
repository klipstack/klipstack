import type { FeedPage, FeedPost } from "@klipstack/sdk"
import { describe, expect, it } from "vitest"
import { caughtUp, savedArticle, withFresh, withMore, withSaved } from "./feed"

const post = (id: string, more: Partial<FeedPost> = {}): FeedPost => ({
	id,
	title: `Post ${id}`,
	url: `https://example.com/${id}`,
	author: null,
	excerpt: null,
	publishedAt: null,
	new: true,
	savedArticleId: null,
	...more,
})

const site = (id: string, items: FeedPost[], nextCursor: string | null) => ({
	id,
	title: `Site ${id}`,
	siteUrl: `https://${id}.example.com`,
	notUpdating: false,
	newCount: items.length,
	items,
	moreItems: nextCursor ? 1 : 0,
	nextCursor,
})

const page: FeedPage = {
	listedAt: "2026-11-30T00:00:00.000Z",
	feeds: [site("a", [post("1"), post("2")], "c1"), site("b", [post("3")], "c2")],
	quietFeeds: [],
}

describe("withMore", () => {
	it("adds a site's next posts after its own, once each, and keeps the other sites", () => {
		const next: FeedPage = { ...page, feeds: [site("a", [post("2"), post("4")], null)] }
		const after = withMore(page, "a", next)
		expect(after.feeds[0]!.items.map((p) => p.id)).toEqual(["1", "2", "4"])
		expect(after.feeds[0]!.nextCursor).toBeNull()
		expect(after.feeds[1]).toBe(page.feeds[1])
	})

	it("ends a site's posts when the next page has none of it", () => {
		const after = withMore(page, "b", { ...page, feeds: [] })
		expect(after.feeds[1]!.items.map((p) => p.id)).toEqual(["3"])
		expect(after.feeds[1]!.nextCursor).toBeNull()
	})
})

describe("withFresh", () => {
	it("keeps the posts Show More added past the fresh first page, and their cursor", () => {
		const shown: FeedPage = {
			...page,
			feeds: [
				site("a", [post("1"), post("2"), post("4"), post("5")], "c9"),
				site("b", [post("3")], "c2"),
				site("gone", [post("7")], null),
			],
		}
		const fresh: FeedPage = {
			...page,
			feeds: [
				site("a", [post("0"), post("1"), post("2", { savedArticleId: "x", new: false })], "c1"),
				site("b", [post("3"), post("6")], "c3"),
				site("new", [post("8")], null),
			],
		}
		const after = withFresh(shown, fresh)
		expect(after.feeds.map((f) => f.id)).toEqual(["a", "b", "new"])
		expect(after.feeds[0]!.items.map((p) => p.id)).toEqual(["0", "1", "2", "4", "5"])
		expect(after.feeds[0]!.items[2]!.savedArticleId).toBe("x")
		expect(after.feeds[0]!.nextCursor).toBe("c9")
		expect(after.feeds[1]).toBe(fresh.feeds[1])
		expect(withFresh(null, fresh)).toBe(fresh)
	})
})

describe("caughtUp", () => {
	it("holds when every post was seen or saved", () => {
		const seen = site("a", [post("1", { new: false }), post("2", { savedArticleId: "x" })], null)
		expect(caughtUp({ ...page, feeds: [seen] })).toBe(true)
		expect(caughtUp({ ...page, feeds: [seen, site("b", [post("3")], null)] })).toBe(false)
	})
})

describe("withSaved", () => {
	it("marks the one post saved, and no longer new", () => {
		const after = withSaved(page, "2", "article-2")
		expect(after.feeds[0]!.items[1]).toMatchObject({ savedArticleId: "article-2", new: false })
		expect(after.feeds[0]!.items[0]).toBe(page.feeds[0]!.items[0])
		expect(after.feeds[1]).toBe(page.feeds[1])
	})
})

describe("savedArticle", () => {
	it("gives the saved post's article", () => {
		const answer = { saved: [{ itemId: "1", articleId: "x" }], notFound: [], notSaved: [] }
		expect(savedArticle(answer, "1")).toBe("x")
	})

	it("throws the refusal, with its code, and a post gone", () => {
		const refused = {
			saved: [],
			notFound: [],
			notSaved: [{ itemId: "1", code: "limit_reached", message: "At the limit." }],
		}
		expect(() => savedArticle(refused, "1")).toThrow(
			expect.objectContaining({ message: "At the limit.", code: "limit_reached" }),
		)
		expect(() => savedArticle({ saved: [], notFound: ["1"], notSaved: [] }, "1")).toThrow(
			expect.objectContaining({ code: "not_found" }),
		)
	})
})
