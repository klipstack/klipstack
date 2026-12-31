import { expect, it, vi } from "vitest"
import { waitForPage } from "./wait-for-page"

it.each(["complete", "timeout"])("ends the wait on %s and removes the listener", async (event) => {
	vi.useFakeTimers()
	try {
		const listeners = new Set<(id: number, change: { status: string }) => void>()
		const tabs = {
			get: async () => ({ status: "loading" }),
			onUpdated: {
				addListener: listeners.add.bind(listeners),
				removeListener: listeners.delete.bind(listeners),
			},
		}
		let ready = false
		const waiting = waitForPage(tabs, 7).then(() => {
			ready = true
		})
		for (const update of listeners) update(8, { status: "complete" })
		await vi.advanceTimersByTimeAsync(event === "complete" ? 100 : 1999)
		expect(ready).toBe(false)
		if (event === "complete") {
			for (const update of listeners) update(7, { status: "complete" })
		} else await vi.advanceTimersByTimeAsync(1)
		await Promise.resolve()
		expect(ready).toBe(true)
		await waiting
		expect(listeners.size).toBe(0)
		expect(vi.getTimerCount()).toBe(0)
	} finally {
		vi.useRealTimers()
	}
})
