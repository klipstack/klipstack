import { describe, expect, it } from "vitest"
import { type FeedOffer, feedAfterLoad, feedError } from "./feed-offer"

const offer = "https://example.com/feed"

describe("feedAfterLoad", () => {
	it("offers the feed the article's details name, and none without one", () => {
		expect(feedAfterLoad(null, "a", offer, "Example")).toEqual({
			articleId: "a",
			url: offer,
			site: "Example",
			state: "offer",
			error: null,
		})
		expect(feedAfterLoad(null, "a", null, "Example")).toBeNull()
	})

	it("keeps saying Following when the article loads again, as the server no longer offers it", () => {
		const following: FeedOffer = {
			articleId: "a",
			url: offer,
			site: "Example",
			state: "following",
			error: null,
		}
		// Translated, shown in its original, or read again: the same article, no offer now.
		expect(feedAfterLoad(following, "a", null, "Example")).toBe(following)
		// Another article starts from its own offer.
		expect(feedAfterLoad(following, "b", null, "Other")).toBeNull()
		// An offer not taken yet follows the details, which may no longer offer it.
		expect(feedAfterLoad({ ...following, state: "offer" }, "a", null, "Example")).toBeNull()
	})
})

describe("feedError", () => {
	it("says why in the web's words, and falls back to the server's message", () => {
		expect(feedError({ code: "fetch_failed", message: "x" })).toBe("We could not reach that site.")
		expect(feedError({ code: "limit_reached", message: "x" })).toBe(
			"You follow as many feeds as an account can. Unfollow one to follow another.",
		)
		expect(feedError(new Error("Something else."))).toBe("Something else.")
	})
})
