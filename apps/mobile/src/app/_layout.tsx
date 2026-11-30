import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from "expo-router"
import * as SplashScreen from "expo-splash-screen"
import { StatusBar } from "expo-status-bar"
import { useEffect, useMemo } from "react"
import { useColorScheme } from "react-native"
import { ToastHost } from "@/components/toast-host"
import { AuthProvider, useAuth } from "@/lib/auth"
import { installLanguageNames } from "@/lib/display-names"
import { t } from "@/lib/i18n"
import { loadColorScheme } from "@/lib/reader-files"
import { applyColorScheme, headerType, useColors } from "@/lib/theme"
import { reloadNextUpInBackground } from "@/lib/widget"

// The launch screen stays up until the app knows whether it is signed in, then fades.
void SplashScreen.preventAutoHideAsync()
// Light or dark as chosen in the reader's Appearance, before the first screen draws.
applyColorScheme(loadColorScheme())
SplashScreen.setOptions({ duration: 250, fade: true })
// Languages' names (the reader's translation bar), which Hermes's Intl can't give.
installLanguageNames()

// A link that opens the app on an article (the home screen widget's) puts the tabs under the
// reader, so its back button leads somewhere.
export const unstable_settings = { anchor: "(tabs)" }

export default function RootLayout() {
	// The home screen widget catches up with what was read here.
	useEffect(reloadNextUpInBackground, [])
	return (
		<AuthProvider>
			<StatusBar style="auto" />
			<Themed>
				<Screens />
				<ToastHost />
			</Themed>
		</AuthProvider>
	)
}

/** Navigation in the app's colors: without it, screens flash white when tabs switch. */
function Themed({ children }: { children: React.ReactNode }) {
	const dark = useColorScheme() === "dark"
	const colors = useColors()
	const theme = useMemo(() => {
		const base = dark ? DarkTheme : DefaultTheme
		return {
			...base,
			colors: {
				...base.colors,
				primary: colors.accent,
				background: colors.bg,
				card: colors.bg,
				text: colors.fg,
				border: colors.border,
			},
		}
	}, [dark, colors])
	return <ThemeProvider value={theme}>{children}</ThemeProvider>
}

function Screens() {
	const { state } = useAuth()
	const colors = useColors()
	const loading = state.status === "loading"
	useEffect(() => {
		if (!loading) SplashScreen.hide()
	}, [loading])
	if (loading) return null
	return (
		<Stack
			screenOptions={{
				...headerType,
				headerTintColor: colors.fg,
				contentStyle: { backgroundColor: colors.bg },
			}}
		>
			<Stack.Protected guard={state.status === "outdated"}>
				<Stack.Screen name="update" options={{ headerShown: false }} />
			</Stack.Protected>
			<Stack.Protected guard={state.status === "signed-in"}>
				<Stack.Screen name="(tabs)" options={{ headerShown: false }} />
				{/* Over the tabs, full screen: the back button returns to whichever tab opened it. It
				    shows no title, but VoiceOver reads one: without it, "(tabs)". */}
				<Stack.Screen
					name="read/[id]"
					options={{
						title: "",
						headerBackTitle: t("account.screens.back"),
						headerBackButtonDisplayMode: "minimal",
					}}
				/>
				{/* Over the tabs too, from Home's card and the Library: the reader opens over it. Its
				    cards swipe sideways, so going back is from the edge only, not iOS 26's whole width. */}
				<Stack.Screen
					name="review"
					options={{
						title: t("home.review.title"),
						headerBackTitle: t("account.screens.back"),
						headerBackButtonDisplayMode: "minimal",
						fullScreenGestureEnabled: false,
						// Its cards are no scroll view that would inset itself: Expo Router 58's see-through
						// header on iOS 26 would cover the top line.
						headerTransparent: false,
					}}
				/>
				{/* Over the tabs too, from Home's empty state and the Library: the reader opens over it. */}
				<Stack.Screen
					name="discover"
					options={{
						title: t("account.screens.discover"),
						headerBackTitle: t("account.screens.back"),
						headerBackButtonDisplayMode: "minimal",
					}}
				/>
				{/* Over the tabs too, from the Library and Home's line: the reader opens over it. */}
				<Stack.Screen
					name="reading"
					options={{
						title: t("library.places.reading"),
						headerBackTitle: t("account.screens.back"),
						headerBackButtonDisplayMode: "minimal",
					}}
				/>
				{/* Over the tabs too, from the Library and the reader's "See posts": the reader opens over it. */}
				<Stack.Screen
					name="feed"
					options={{
						title: t("library.places.feed"),
						headerBackTitle: t("account.screens.back"),
						headerBackButtonDisplayMode: "minimal",
					}}
				/>
				<Stack.Screen
					name="voices"
					options={{ title: t("account.account.voices"), presentation: "modal" }}
				/>
				{/* A sheet with its own stack (`account/_layout.tsx`), from the header's account button. */}
				<Stack.Screen name="account" options={{ headerShown: false, presentation: "modal" }} />
				<Stack.Screen
					name="save"
					options={{ title: t("account.screens.saveLink"), presentation: "modal" }}
				/>
			</Stack.Protected>
			<Stack.Protected guard={state.status === "signed-out"}>
				<Stack.Screen name="sign-in" options={{ headerShown: false }} />
				<Stack.Screen
					name="sign-up"
					options={{
						title: t("account.screens.createAccount"),
						headerBackTitle: t("account.screens.signIn"),
					}}
				/>
			</Stack.Protected>
		</Stack>
	)
}
