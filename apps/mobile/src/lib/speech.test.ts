import { describe, expect, it } from "vitest"
import {
	spokenSentence,
	selectedVoice,
	minutesLeft,
	parseSpeechPrefs,
	speechLanguage,
} from "./speech"

describe("speechLanguage", () => {
	it("takes the language extraction found, with or without a region", () => {
		expect(speechLanguage("en", "")).toBe("en")
		expect(speechLanguage("es-AR", "")).toBe("es")
		expect(speechLanguage("EN_us", "")).toBe("en")
	})

	it("has no voices for other languages", () => {
		expect(speechLanguage("fr", "the and of to is that it in for with")).toBeNull()
	})

	it("guesses from common words when extraction found none", () => {
		expect(
			speechLanguage(null, "The cat sat on the mat, and it was not happy with the rain that day."),
		).toBe("en")
		expect(
			speechLanguage(
				null,
				"El gato se sentó en la alfombra y no estaba contento con la lluvia de ese día.",
			),
		).toBe("es")
	})

	it("doesn't guess from too little text", () => {
		expect(speechLanguage(undefined, "Hello there")).toBeNull()
	})
})

describe("parseSpeechPrefs", () => {
	it("keeps known speeds and well-formed voice ids", () => {
		expect(parseSpeechPrefs('{"voices":{"en":"am_michael","es":"x"},"speed":1.25}')).toEqual({
			voices: { en: "am_michael" },
			speed: 1.25,
		})
	})
})

describe("minutesLeft", () => {
	const sentences = ["a".repeat(1020), "b".repeat(1020)]

	it("estimates the time left at the speed", () => {
		expect(minutesLeft(sentences, 0, 1)).toBe(2)
		expect(minutesLeft(sentences, 1, 1)).toBe(1)
		expect(minutesLeft(sentences, 2, 1)).toBe(0)
	})
})

describe("speech engine", () => {
	it("defaults existing readers to Pocket without losing their Kokoro voice", () => {
		const prefs = parseSpeechPrefs('{"voices":{"en":"af_bella"},"speed":1.5}')
		expect(selectedVoice(prefs, "en")).toBeUndefined()
		expect(selectedVoice({ ...prefs, engine: "kokoro" }, "en")).toBe("af_bella")
	})
	it("keeps the engine and each language's Pocket voice separate", () => {
		const prefs = parseSpeechPrefs(
			'{"engine":"kokoro","pocketVoices":{"en":"pt_michael","es":"pt_lola"},"voices":{"en":"af_heart"}}',
		)
		expect(selectedVoice(prefs, "en")).toBe("af_heart")
		expect(selectedVoice({ ...prefs, engine: "pocket" }, "en")).toBe("pt_michael")
		expect(selectedVoice({ ...prefs, engine: "pocket" }, "es")).toBe("pt_lola")
	})
})

describe("spokenSentence", () => {
	it("leaves Spanish clock times alone", () => {
		expect(spokenSentence("A las 4 a.m. salimos.", "es")).toBe("A las 4 a.m. salimos.")
	})

	it("reads minutes between ten and nineteen", () => {
		expect(spokenSentence("At 4:15 a.m.", "en")).toBe("At four fifteen A M.")
	})

	it("reads both digits in compound minutes", () => {
		expect(spokenSentence("At 4:37 p.m.", "en")).toBe("At four thirty seven P M.")
	})
})
