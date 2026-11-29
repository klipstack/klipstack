import { Rss } from "lucide-react"
import { useState } from "react"
import { Trans, useTranslation } from "react-i18next"
import { Link, useFetcher } from "react-router"
import { errorKey, type SubscribeActionData } from "~/components/add-feed-dialog"

const link =
	"font-medium text-fg underline decoration-border underline-offset-2 hover:decoration-fg disabled:opacity-60"

/**
 * After the article, one quiet line: the site has a feed, and a way to follow it. Following
 * posts `subscribe` to the feed page's action, and the line then says so, with a way to the feed.
 * The offer is the one the page opened with: following does not take the line away.
 */
export function FeedOffer({ url, site }: { url: string | null; site: string }) {
	const { t } = useTranslation("reader")
	const { t: tf } = useTranslation("feed")
	const [offered] = useState(url)
	const fetcher = useFetcher<SubscribeActionData>()
	if (!offered) return null
	const data = fetcher.data
	// A div, not a p: the form inside it would end a paragraph, and the page would not hydrate.
	return (
		<div
			data-testid="reader-feed-offer"
			className="mt-8 flex items-center gap-2 font-sans text-sm text-muted-fg"
		>
			<Rss className="size-4 shrink-0" aria-hidden />
			{data?.ok ? (
				<span role="status">
					<Trans
						t={t}
						i18nKey="feedOffer.following"
						values={{ site }}
						components={{ posts: <Link to="/feed" className={link} /> }}
					/>
				</span>
			) : (
				<fetcher.Form method="post" action="/feed">
					<input type="hidden" name="intent" value="subscribe" />
					<input type="hidden" name="url" value={offered} />
					<Trans
						t={t}
						i18nKey="feedOffer.hasFeed"
						values={{ site }}
						components={{
							follow: (
								// oxlint-disable-next-line jsx-a11y/control-has-associated-label -- Trans fills it
								<button type="submit" className={link} disabled={fetcher.state !== "idle"} />
							),
						}}
					/>
					{data && !data.ok ? (
						<span role="alert" className="ml-2 text-danger">
							{tf(errorKey(data.error.code))}
						</span>
					) : null}
				</fetcher.Form>
			)}
		</div>
	)
}
