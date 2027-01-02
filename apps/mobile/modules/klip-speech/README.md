# klip-speech

The iPhone reads offline with [Pocket TTS by Kyutai](https://huggingface.co/kyutai/pocket-tts)
([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)), converted to
[Core ML by FluidInference](https://huggingface.co/FluidInference/pocket-tts-coreml).
The web app doesn't read aloud.

## Pocket TTS

The app downloads about 391 MB per language, including four voice snapshots.
English starts with Alba and Spanish with Lola. Both also offer Michael, Fantine and Anna.
The Swift package revision in the podspec and the model revision in `PocketPack` go together.
Keep the cache layout and exact byte counts in sync with the package to prevent secondary downloads.
The app uses the October 2026 English checkpoint and the six-layer Spanish checkpoint.
It uses only preset voices. FluidAudio logging is restricted to warnings and above to keep
article text out of logs.

`SpeechEngine` keeps one language in memory. All Core ML stages run on the CPU for locked-screen
playback. `Narrator` schedules 160 ms of audio at a time and marks the sentence once, regardless
of how many buffers it takes. Seeking cancels the stream and invalidates its queued buffers.

## Kokoro fallback

Account → Voices can switch back to [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M)
(Apache-2.0). Each engine keeps its own downloads and voice choices. Playback speed is shared.

1. **Text to phonemes** (`ios/Kokoro/KokoroFrontend.swift`), per sentence:
   - English: numbers spelled out (`EnglishTextNormalizer`), then Kokoro's own pronunciation
     dictionary (Misaki, `us_lexicon_cache.json`), word by word (`KokoroAneEnglishPhonemizer`).
     Words it lacks go to `EnglishFallback`: Misaki's -s/-ed/-ing rules, CMU's dictionary (names;
     `CMUDict`, converted with `Arpabet.misaki` as words are looked up), initialisms and digits,
     compounds, and last `EnglishG2P`, g2p_en's small neural model, read from its own checkpoint
     (`NumpyZip`), that guesses from the spelling. On the 257,000 words of the local library, only
     Greek letters were left.
   - Spanish: spelling rules plus `es_lexicon_cache.json` (`SpanishG2P`).
2. **Phonemes to audio** (`ios/Kokoro/KokoroModel.swift`): Kokoro in ONNX format on ONNX Runtime's
   CPU kernels, two threads, through ONNX Runtime's C++ API (`KokoroOnnx.mm`). Not Core ML: FluidAudio's Core ML Kokoro crashes inside Apple's BNNS on
   iOS 26.4 and later, iOS 27 included (FluidInference/FluidAudio#844, #889), and GPU work isn't
   allowed with the screen locked.
   A seek or stop cancels the current ONNX run. Each piece has separate run options so
   cancelling one cannot interrupt the next.
3. **Playback** (`ios/Kokoro/Narrator.swift`): three sentences rendered ahead of what plays,
   AVAudioEngine with a time-pitch unit for the speed, the lock screen's Now Playing and remote
   commands, audio interruptions and unplugged headphones. Each script caches up to 90 seconds
   of recently rendered Kokoro audio in memory, including upcoming sentences. A new script or
   voice gets a fresh cache. Speed changes reuse the same audio.
4. **Files** (`ios/Kokoro/SpeechFiles.swift`, `Downloader.swift`): the model, dictionaries and voices
   download on first use into Application Support (left out of backups), pinned to one commit of
   each repository. Only Kokoro's `vocab.json` (1 KB) comes with the app, in `ios/Resources`.

The app side: `src/lib/read-aloud.ts` (the reader's hook, which runs the phases and transitions of
`src/lib/read-aloud-machine.ts`, a pure state machine tested with Vitest), `src/components/listen-bar.tsx`,
`src/app/voices.tsx`, and the page's `klipSentences` / `klipSpeaking` in `src/lib/reader-html.ts`.

## Third-party code and data

| What | From | License |
|---|---|---|
| [FluidAudio](https://github.com/FluidInference/FluidAudio) Swift package | Pocket TTS inference | Apache-2.0 |
| `ios/Phonemes/*.swift`, except `Support.swift` | [FluidAudio](https://github.com/FluidInference/FluidAudio) at `762baf6` (2026-09-25) | Apache-2.0, `ios/Phonemes/LICENSE-FluidAudio` |
| `us_lexicon_cache.json`, `es_lexicon_cache.json` (downloaded) | [FluidInference/kokoro-82m-coreml](https://huggingface.co/FluidInference/kokoro-82m-coreml), from Misaki and ipa-dict | Apache-2.0; ipa-dict MIT |
| ONNX Runtime 1.30.0 (`ios/onnxruntime/KlipOnnxRuntime.podspec`) | the [Microsoft.ML.OnnxRuntime](https://www.nuget.org/packages/Microsoft.ML.OnnxRuntime/1.30.0) NuGet package's `onnxruntime.xcframework`, signed by Microsoft, sha256 pinned | MIT |
| `model.onnx`, `voices/*.bin` (downloaded) | [onnx-community/Kokoro-82M-v1.0-ONNX](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX) | Apache-2.0 |
| `cmudict.dict` (downloaded) | [CMUdict](https://github.com/cmusphinx/cmudict) at `7479086` | BSD-style |
| `checkpoint20.npz` (downloaded) | [g2p_en](https://github.com/Kyubyong/g2p) at `c6439c2` | Apache-2.0 |
| `ios/Resources/vocab.json` | Kokoro's `config.json` (`vocab`) | Apache-2.0 |

Changes to the FluidAudio files: `Support.swift` replaces what they used from the rest of
FluidAudio (logger, errors, constants, number spelling; no NeMo normalizer), and
`KokoroAneEnglishPhonemizer.swift` passes the word as written to its fallback. It also uses
Apple’s on-device part-of-speech tagger and a few contextual cues to distinguish the verb
forms of “live” and “lives” from “live music” and “our lives”.

## ONNX Runtime

The `onnxruntime-objc` and `onnxruntime-c` pods can't be installed since November 2026: they
download from download.onnxruntime.ai, which fails TLS, and microsoft/onnxruntime is gone from
GitHub. NuGet, PyPI and npm still have Microsoft's builds. `KlipOnnxRuntime` takes the iOS
framework from the NuGet package, and `KokoroOnnx.mm` replaces the Objective-C wrapper, whose
source only that host served. The podspec lives below `ios/` so Expo's autolinking doesn't install
it as a local pod (which skips the download); `app.json` adds it to the Podfile through
expo-build-properties' `extraPods`. To change the version, change it in both podspecs and replace
the sha256 with the new package's (`shasum -a 256` of the `.nupkg`).

## Native checks

Run `scripts/test-speech` from `apps/mobile` on a Mac with Xcode. It checks English pronunciation, cached playback, pack membership,
engine isolation, frame grouping, final partial buffers and cancellation after a seek.
