import type { KlipstackClient, LinkPreview } from "@klipstack/sdk"
import { Image } from "expo-image"
import { type SFSymbol, SymbolView } from "expo-symbols"
import { useEffect, useState } from "react"
import {
	ActivityIndicator,
	Linking,
	Modal,
	Pressable,
	ScrollView,
	Share,
	StyleSheet,
	Text,
	View,
} from "react-native"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { copyText } from "@/lib/clipboard"
import { errorMessage, t } from "@/lib/i18n"
import type { Colors } from "@/lib/theme"

/** A link tapped in an article (its URL and its text), or a post in the feed (`post`). */
export type TappedLink = {
	href: string
	text: string
	/**
	 * A feed post: what the feed says of it, shown at once, and how it is saved
	 * (`POST /feed/items/save`, which marks it saved in the feed). Saved, it reads as the article.
	 */
	post?: {
		site: string
		author: string | null
		excerpt: string | null
		savedArticleId: string | null
		/** Saves it; resolves to its article. */
		save: () => Promise<string>
	}
}

/**
 * What to do with a link in an article, as the web reader's link card: what the page is (its
 * site, picture, title, author and description, from `GET /links/preview`), then save it to
 * Klipstack (or read it there, when it is saved), open it in the phone's browser, copy or share
 * it. Whether it is saved is asked when the card opens (`POST /articles/lookup`).
 */
export function LinkCard({
	link,
	client,
	onClose,
	onRead,
	colors,
}: {
	link: TappedLink | null
	client: KlipstackClient | null
	onClose: () => void
	/** Opens a saved article in the reader. */
	onRead: (id: string) => void
	colors: Colors
}) {
	const insets = useSafeAreaInsets()
	return (
		<Modal visible={link !== null} transparent animationType="slide" onRequestClose={onClose}>
			<Pressable
				accessibilityLabel={t("common.actions.close")}
				style={styles.fill}
				onPress={onClose}
			/>
			{link ? (
				<View
					style={[
						styles.card,
						{
							backgroundColor: colors.bg,
							borderColor: colors.border,
							paddingBottom: Math.max(insets.bottom, 16),
						},
					]}
				>
					{/* A new link: the key resets what the card knows about it. */}
					<About key={`about:${link.href}`} link={link} client={client} colors={colors} />
					<SaveRow key={link.href} link={link} client={client} onRead={onRead} colors={colors} />
					<Row
						label={t("library.actions.openOriginal")}
						symbol="safari"
						colors={colors}
						onPress={() => {
							onClose()
							void Linking.openURL(link.href)
						}}
					/>
					<Row
						label={t("library.actions.copyLink")}
						symbol="link"
						colors={colors}
						onPress={() => {
							onClose()
							void copyText(link.href)
						}}
					/>
					<Row
						label={t("library.link.share")}
						symbol="square.and.arrow.up"
						colors={colors}
						onPress={() => {
							onClose()
							void Share.share({ url: link.href })
						}}
					/>
				</View>
			) : null}
		</Modal>
	)
}

type Saved =
	| { state: "checking" }
	| { state: "unsaved" }
	| { state: "saving" }
	| { state: "saved"; id: string; justSaved: boolean }
	| { state: "failed"; message: string }

/**
 * The page behind the link. Its site (or host) and the link's text show at once; the preview
 * fills in the rest, and a page without one keeps them.
 */
function About({
	link,
	client,
	colors,
}: {
	link: TappedLink
	client: KlipstackClient | null
	colors: Colors
}) {
	// undefined while loading; null when there is none.
	const [preview, setPreview] = useState<LinkPreview | null | undefined>(undefined)
	const [imageFailed, setImageFailed] = useState(false)

	useEffect(() => {
		if (!client) return
		let live = true
		client.links
			.preview(link.href)
			.then(({ preview }) => live && setPreview(preview))
			// Older servers, the rate limit, no network: the card works without it.
			.catch(() => live && setPreview(null))
		return () => {
			live = false
		}
	}, [client, link.href])

	const post = link.post
	const title = (post && link.text) || preview?.title || link.text || hostOf(link.href)
	const image = preview?.imageUrl && !imageFailed ? preview.imageUrl : null
	return (
		<ScrollView style={styles.about} contentContainerStyle={styles.aboutContent} bounces={false}>
			{image ? (
				<Image
					source={{ uri: image }}
					onError={() => setImageFailed(true)}
					contentFit="cover"
					transition={150}
					accessibilityIgnoresInvertColors
					style={[styles.image, { backgroundColor: colors.muted }]}
				/>
			) : null}
			<Text style={[styles.site, { color: colors.mutedFg }]} numberOfLines={1}>
				{post?.site || preview?.siteName || hostOf(link.href)}
			</Text>
			<Text style={[styles.title, { color: colors.fg }]} numberOfLines={3}>
				{title}
			</Text>
			{post?.author || preview?.author ? (
				<Text style={[styles.author, { color: colors.mutedFg }]} numberOfLines={1}>
					{post?.author || preview?.author}
				</Text>
			) : null}
			{post?.excerpt || preview?.description ? (
				<Text style={[styles.description, { color: colors.mutedFg }]} numberOfLines={4}>
					{post?.excerpt || preview?.description}
				</Text>
			) : null}
			{/* A post's words are known: only its picture may still come. */}
			{preview === undefined && !post ? (
				<View accessibilityLabel={t("library.link.loadingPreview")} style={styles.placeholder}>
					<View style={[styles.bar, { backgroundColor: colors.muted }]} />
					<View style={[styles.bar, styles.shortBar, { backgroundColor: colors.muted }]} />
				</View>
			) : null}
		</ScrollView>
	)
}

/** "Save to Klipstack", or "Read in Klipstack" when the link is in the library. */
function SaveRow({
	link,
	client,
	onRead,
	colors,
}: {
	link: TappedLink
	client: KlipstackClient | null
	onRead: (id: string) => void
	colors: Colors
}) {
	const post = link.post
	// A post's feed says whether it is saved: no need to ask.
	const [saved, setSaved] = useState<Saved>(
		post
			? post.savedArticleId
				? { state: "saved", id: post.savedArticleId, justSaved: false }
				: { state: "unsaved" }
			: { state: "checking" },
	)

	useEffect(() => {
		if (!client || post) return
		let live = true
		client.articles
			.lookup([link.href])
			.then(({ items }) => {
				if (!live) return
				const id = items[0]?.id
				setSaved(id ? { state: "saved", id, justSaved: false } : { state: "unsaved" })
			})
			// Unknown: offer to save; saving a saved link returns it.
			.catch(() => live && setSaved({ state: "unsaved" }))
		return () => {
			live = false
		}
	}, [client, link.href, post])

	/** Saves it, and with `read`, opens it in the reader once saved. */
	async function save(read = false) {
		if (!client) return
		setSaved({ state: "saving" })
		try {
			const id = post
				? await post.save()
				: (await client.articles.save({ url: link.href })).article.id
			setSaved({ state: "saved", id, justSaved: true })
			if (read) onRead(id)
		} catch (e) {
			setSaved({ state: "failed", message: errorMessage(e) })
		}
	}

	if (saved.state === "checking" || saved.state === "saving")
		return (
			<View style={styles.row}>
				<ActivityIndicator color={colors.mutedFg} style={styles.icon} />
				<Text style={[styles.label, { color: colors.mutedFg }]}>
					{saved.state === "saving" ? t("library.link.saving") : t("library.link.save")}
				</Text>
			</View>
		)
	if (saved.state === "saved")
		return (
			<>
				{saved.justSaved ? (
					<View style={styles.row}>
						<SymbolView
							name="checkmark.circle.fill"
							tintColor={colors.accent}
							size={22}
							style={styles.icon}
							accessibilityElementsHidden
						/>
						<Text style={[styles.label, { color: colors.fg }]}>{t("library.link.saved")}</Text>
					</View>
				) : null}
				<Row
					label={t("library.link.read")}
					symbol="book"
					colors={colors}
					onPress={() => onRead(saved.id)}
				/>
			</>
		)
	return (
		<>
			<Row
				label={t("library.link.save")}
				symbol="plus.circle"
				colors={colors}
				onPress={() => void save()}
			/>
			{post ? (
				<Row
					label={t("library.link.saveRead")}
					symbol="book"
					colors={colors}
					onPress={() => void save(true)}
				/>
			) : null}
			{saved.state === "failed" ? (
				<Text style={[styles.error, { color: colors.danger }]}>{saved.message}</Text>
			) : null}
		</>
	)
}

function Row({
	label,
	symbol,
	colors,
	onPress,
}: {
	label: string
	symbol: SFSymbol
	colors: Colors
	onPress: () => void
}) {
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={label}
			onPress={onPress}
			style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.muted }]}
		>
			<SymbolView name={symbol} tintColor={colors.accent} size={22} style={styles.icon} />
			<Text style={[styles.label, { color: colors.fg }]}>{label}</Text>
		</Pressable>
	)
}

/** The site's address without "www.": dropbox.com, en.wikipedia.org. */
export function hostOf(url: string): string {
	try {
		return new URL(url).hostname.replace(/^www\./, "")
	} catch {
		return url
	}
}

const styles = StyleSheet.create({
	fill: { flex: 1 },
	card: {
		paddingTop: 18,
		paddingHorizontal: 8,
		borderTopLeftRadius: 20,
		borderTopRightRadius: 20,
		borderWidth: StyleSheet.hairlineWidth,
		shadowColor: "#000",
		shadowOpacity: 0.18,
		shadowRadius: 16,
		shadowOffset: { width: 0, height: -2 },
	},
	about: { maxHeight: 420, flexGrow: 0 },
	aboutContent: { paddingHorizontal: 12, paddingBottom: 12, gap: 6 },
	image: { height: 160, borderRadius: 12, marginBottom: 6 },
	site: { fontSize: 13, fontWeight: "500" },
	title: { fontSize: 18, fontWeight: "600", lineHeight: 23 },
	author: { fontSize: 14 },
	description: { fontSize: 15, lineHeight: 21 },
	placeholder: { gap: 8, paddingTop: 4 },
	bar: { height: 8, borderRadius: 4 },
	shortBar: { width: "66%" },
	row: {
		flexDirection: "row",
		alignItems: "center",
		gap: 14,
		minHeight: 50,
		paddingHorizontal: 12,
		borderRadius: 10,
	},
	icon: { width: 26, height: 26 },
	label: { fontSize: 17 },
	error: { fontSize: 14, paddingHorizontal: 12, paddingBottom: 8 },
})
