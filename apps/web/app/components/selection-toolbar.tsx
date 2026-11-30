import { Copy, MessageSquarePlus } from "lucide-react"
import { useTranslation } from "react-i18next"
import { cn } from "~/lib/utils"
import { AiToolbarButtons } from "./ai-toolbar-buttons"
import { HighlighterNibs } from "./highlighter-nibs"
import { ReaderToolbar, TOOLBAR_ICON_BUTTON } from "./reader-toolbar"
import { tooltip } from "./tooltip-host"

/**
 * What can be done with text selected in the article: highlight it in one of the five colors (two
 * words or more), or with a note straight away, copy it, ask AI about it (with AI answers on).
 */
export function SelectionToolbar({
	rect,
	scrollY,
	onHighlight,
	onHighlightWithNote,
	onCopy,
	onClose,
	disabled,
	canHighlight = true,
	onAsk,
}: {
	/** Where the selection's first line was on screen when measured. */
	rect: DOMRect
	/** The page's scroll offset at that moment. */
	scrollY: number
	/** Highlights it in that color. Absent where nothing can be highlighted (a translated article's original text). */
	onHighlight?: (color: number) => void
	/** Highlights it and opens its note. */
	onHighlightWithNote?: () => void
	onCopy: () => void
	onClose: () => void
	disabled?: boolean
	/** One word is a lookup, not a highlight. */
	canHighlight?: boolean
	/** With AI answers on: ask AI about it. */
	onAsk?: () => void
}) {
	const { t } = useTranslation("reader")
	return (
		<ReaderToolbar
			label={t("highlights.selection.label")}
			rect={rect}
			scrollY={scrollY}
			width={(onHighlight ? 212 : 40) + (onAsk ? 100 : 0)}
			onClose={onClose}
			disabled={disabled}
		>
			{onHighlight ? (
				<>
					{/* The colors have the touch sheet's first row to themselves, as in a highlight's. With
					    one word they can't be pressed, and the row's tooltip says why. */}
					<div
						className={cn(
							"flex pointer-coarse:basis-full",
							!canHighlight && "cursor-not-allowed [&_button]:pointer-events-none",
						)}
						{...(canHighlight ? {} : tooltip(t("highlights.selection.oneWord")))}
					>
						<HighlighterNibs
							value={-1}
							onChange={onHighlight}
							disabled={disabled || !canHighlight}
							groupLabel={t("highlights.selection.highlight")}
						/>
					</div>
					<span aria-hidden className="mx-0.5 h-5 w-px bg-border pointer-coarse:hidden" />
					<button
						type="button"
						disabled={disabled}
						// Not `disabled`: a disabled button gets no hover, and its tooltip says why it can't be used.
						aria-disabled={!canHighlight || undefined}
						onClick={canHighlight ? onHighlightWithNote : undefined}
						className={TOOLBAR_ICON_BUTTON}
						aria-label={t("highlights.selection.highlightWithNote")}
						{...tooltip(
							canHighlight
								? t("highlights.selection.highlightWithNote")
								: t("highlights.selection.oneWord"),
						)}
					>
						<MessageSquarePlus className="size-4" aria-hidden />
					</button>
				</>
			) : null}
			<button
				type="button"
				disabled={disabled}
				onClick={onCopy}
				className={TOOLBAR_ICON_BUTTON}
				aria-label={t("highlights.selection.copy")}
				{...tooltip(t("highlights.selection.copy"))}
			>
				<Copy className="size-4" aria-hidden />
			</button>
			{onAsk ? <AiToolbarButtons onAsk={onAsk} /> : null}
		</ReaderToolbar>
	)
}
