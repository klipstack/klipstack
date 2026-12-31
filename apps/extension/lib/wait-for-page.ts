type Update = (id: number, change: { status?: string }) => void
interface Tabs {
	get(id: number): Promise<{ status?: string }>
	onUpdated: {
		addListener(listener: Update): void
		removeListener(listener: Update): void
	}
}

// An injected script waiting for load can itself delay load in Chromium. Wait outside the page.
export function waitForPage(tabs: Tabs, tabId: number) {
	return new Promise<void>((resolve) => {
		function finish() {
			clearTimeout(timer)
			tabs.onUpdated.removeListener(updated)
			resolve()
		}
		function updated(id: number, change: { status?: string }) {
			if (id === tabId && change.status === "complete") finish()
		}
		const timer = setTimeout(finish, 2000)
		tabs.onUpdated.addListener(updated)
		// Subscribe first so a load between the two calls cannot be missed.
		void tabs.get(tabId).then((tab) => {
			if (tab.status === "complete") finish()
		}, finish)
	})
}
