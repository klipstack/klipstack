import type { FeedPage, FeedPost, FeedSection } from "@klipstack/sdk"
import { router, useFocusEffect } from "expo-router"
import { useCallback, useRef, useState } from "react"
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native"
import { LinkCard, type TappedLink } from "@/components/link-card"
import { Paper } from "@/components/paper"
import { shortDate } from "@/lib/article-meta"
import { useAuth } from "@/lib/auth"
import { caughtUp, savedArticle, withFresh, withMore, withSaved } from "@/lib/feed"
import { errorMessage, t } from "@/lib/i18n"
import { type Colors, fonts, useColors } from "@/lib/theme"

/**
 * The feed, as the web's /feed lists it: the sites followed, newest activity first, each with its
 * latest posts and more on asking (`GET /feed`). A tap on a post opens the link card with what the
 * feed says of it: save it (`POST /feed/items/save`), save and read it, or read it once saved;
 * open the original, copy or share it. From the Library and the reader's "See posts".
 */
export default function Feed() {
	const { state } = useAuth()
	const client = state.status === "signed-in" ? state.client : null
	const colors = useColors()
	const [page, setPage] = useState<FeedPage | null>(null)
	const [error, setError] = useState<string | null>(null)
	const [loadingMore, setLoadingMore] = useState<string | null>(null)
	const [link, setLink] = useState<TappedLink | null>(null)
	const latest = useRef(0)

	// Again on each return: a post read in the reader is saved now. The posts Show More added stay.
	useFocusEffect(
		useCallback(() => {
			if (!client) return
			const mine = ++latest.current
			client.feed
				.get()
				.then((answer) => {
					if (mine !== latest.current) return
					setPage((p) => withFresh(p, answer))
					setError(null)
				})
				.catch((e: unknown) => {
					if (mine === latest.current) setError(errorMessage(e))
				})
		}, [client]),
	)

	async function more(section: FeedSection) {
		if (!client || !section.nextCursor) return
		setLoadingMore(section.id)
		try {
			const next = await client.feed.get({ feed: section.id, cursor: section.nextCursor })
			setPage((p) => p && withMore(p, section.id, next))
		} catch (e) {
			setError(errorMessage(e))
		}
		setLoadingMore(null)
	}

	function open(section: FeedSection, post: FeedPost) {
		setLink({
			href: post.url,
			text: post.title ?? "",
			post: {
				site: section.title,
				author: post.author,
				excerpt: post.excerpt,
				savedArticleId: post.savedArticleId,
				save: async () => {
					if (!client) throw new Error(t("common.errors.signedOut"))
					const id = savedArticle(await client.feed.saveItems([post.id]), post.id)
					setPage((p) => p && withSaved(p, post.id, id))
					return id
				},
			},
		})
	}

	// The card beside the paper, not in it: the paper is a native view (modules/klip-paper) that
	// takes one child, and a modal's contents coming and going under it crash React Native's mount.
	return (
		<>
			<Paper>
				<ScrollView
					contentInsetAdjustmentBehavior="automatic"
					contentContainerStyle={styles.page}
					testID="feed"
				>
					{error ? <Text style={[styles.note, { color: colors.danger }]}>{error}</Text> : null}
					{!page ? (
						error ? null : (
							<ActivityIndicator color={colors.mutedFg} style={styles.loading} />
						)
					) : page.feeds.length === 0 ? (
						<View style={styles.empty}>
							<Text style={[styles.emptyTitle, { color: colors.fg }]}>
								{page.quietFeeds.length ? t("library.feed.caughtUp") : t("library.feed.emptyTitle")}
							</Text>
							{page.quietFeeds.length ? null : (
								<Text style={[styles.note, { color: colors.mutedFg }]}>
									{t("library.feed.empty")}
								</Text>
							)}
						</View>
					) : (
						<>
							{caughtUp(page) ? (
								<Text style={[styles.note, { color: colors.mutedFg }]}>
									{t("library.feed.caughtUp")}
								</Text>
							) : null}
							{page.feeds.map((section) => (
								<View key={section.id} style={styles.section}>
									<Text style={[styles.site, { color: colors.fg }]} numberOfLines={1}>
										{section.title}
									</Text>
									{section.notUpdating ? (
										<Text style={[styles.meta, { color: colors.mutedFg }]}>
											{t("library.feed.notUpdating")}
										</Text>
									) : null}
									{section.items.map((post) => (
										<PostRow
											key={post.id}
											post={post}
											colors={colors}
											onPress={() => open(section, post)}
										/>
									))}
									{section.nextCursor ? (
										<Pressable
											accessibilityRole="button"
											onPress={() => void more(section)}
											disabled={loadingMore === section.id}
											style={styles.more}
										>
											{loadingMore === section.id ? (
												<ActivityIndicator color={colors.mutedFg} />
											) : (
												<Text style={[styles.moreLabel, { color: colors.accent }]}>
													{t("library.feed.more")}
												</Text>
											)}
										</Pressable>
									) : null}
								</View>
							))}
						</>
					)}
				</ScrollView>
			</Paper>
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
		</>
	)
}

/** A post: its title, then whether it is new or saved, its author and its date. */
function PostRow({
	post,
	colors,
	onPress,
}: {
	post: FeedPost
	colors: Colors
	onPress: () => void
}) {
	const date = shortDate(post.publishedAt)
	const meta = [
		post.savedArticleId ? t("library.feed.saved") : post.new ? t("library.feed.new") : null,
		post.author,
		date,
	].filter(Boolean)
	return (
		<Pressable
			accessibilityRole="button"
			onPress={onPress}
			style={({ pressed }) => [styles.post, pressed && { backgroundColor: colors.muted }]}
		>
			<Text style={[styles.title, { color: colors.fg }]} numberOfLines={3}>
				{post.title || t("library.feed.untitled")}
			</Text>
			{meta.length ? (
				<Text style={[styles.meta, { color: colors.mutedFg }]} numberOfLines={1}>
					{meta.join(" · ")}
				</Text>
			) : null}
		</Pressable>
	)
}

const styles = StyleSheet.create({
	page: { padding: 16, gap: 28, paddingBottom: 48 },
	loading: { marginTop: 48 },
	empty: { gap: 8, marginTop: 32 },
	emptyTitle: { fontFamily: fonts.display, fontSize: 22 },
	note: { fontSize: 15, lineHeight: 21 },
	section: { gap: 4 },
	site: { fontFamily: fonts.display, fontSize: 22, marginBottom: 4 },
	post: {
		paddingVertical: 10,
		paddingHorizontal: 8,
		marginHorizontal: -8,
		borderRadius: 10,
		gap: 3,
	},
	title: { fontSize: 17, fontWeight: "600", lineHeight: 22 },
	meta: { fontSize: 13 },
	more: { paddingVertical: 10, minHeight: 44, justifyContent: "center" },
	moreLabel: { fontSize: 15, fontWeight: "500" },
})
