import Foundation

@main
struct SpeechTest {
  static func main() async throws {
    // The shipped dictionary contains only the long vowel, even for verbs.
    let english = KokoroAneEnglishPhonemizer(
      wordToPhonemes: ["live": ["lˈIv"], "lives": ["lˈIvz"], "alive": ["əlˈIv"]])
    let cases = [
      ("Decide how to live your life.", "lˈɪv"),
      ("We watched a live concert from the small town where my parents live.", "lˈIv lˈɪv"),
      ("We are live here in London.", "lˈIv"),
      ("Live and on demand.", "lˈIv"),
      ("We go live tomorrow.", "lˈIv"),
      ("Watch the game live here.", "lˈIv"),
      ("We are broadcasting live here in London.", "lˈIv"),
      ("We live here.", "lˈɪv"),
      ("Watch it live.", "lˈIv"),
      ("Live music makes me feel alive.", "lˈIv əlˈIv"),
      ("Live and let live.", "lˈɪv lˈɪv"),
      ("She lives here.", "lˈɪvz"),
      ("They saved our lives.", "lˈIvz"),
    ]
    for (sentence, expected) in cases {
      let actual = try await english.phonemize(sentence) { _ in nil }
      precondition(actual == expected, "\(sentence) got \(actual), expected \(expected)")
    }

    for language in [KokoroFrontend.Language.english, .spanish] {
      let names = [language == .english ? "alba" : "lola", "michael", "fantine", "anna"]
      let voices = Voices.all(language, kokoro: false)
      precondition(voices.map(\.id) == names.map { "pt_" + $0 })
      let files = SpeechFiles.pack(language, kokoro: false)
      let snapshots = files.filter { $0.name.hasSuffix(".safetensors") }
      precondition(snapshots.map { $0.url.deletingPathExtension().lastPathComponent }.sorted() == names.sorted())
      let legacy = SpeechFiles.pack(language, kokoro: true)
      precondition(Set(files.map(\.name)).isDisjoint(with: legacy.map(\.name)))
    }
    var stream = SpeechStream(generation: 1)
    let frame = [Float](repeating: 1, count: 1920)
    precondition(stream.append(frame, generation: 1) == nil)
    precondition(stream.append(frame, generation: 1) == (frame + frame))
    precondition(stream.append(frame, generation: 1) == nil)
    precondition(stream.finish(generation: 1) == frame)
    precondition(stream.finish(generation: 1) == nil)
    precondition(stream.append(frame, generation: 1) == nil)
    precondition(stream.append(frame, generation: 2) == nil)
    precondition(stream.finish(generation: 2) == nil)
    // Seek to a rendered sentence without synthesizing again, including after a skip.
    let cache = SentenceAudioCache(maxSamples: 4)
    var renders = 0
    func read(_ index: Int) async throws -> [Float] {
      try await cache.audio(for: index) {
        renders += 1
        return [Float(index), Float(index)]
      }
    }
    _ = try await read(0)
    _ = try await read(1)
    let replay = try await read(0)
    precondition(replay == [0, 0] && renders == 2)
    _ = try await read(2)
    _ = try await read(0)
    precondition(renders == 3)
    _ = try await read(1)
    precondition(renders == 4)
    let newScript = SentenceAudioCache()
    let changed = try await newScript.audio(for: 0) { [42] }
    precondition(changed == [42])
    for invalid: [Float] in [[], [1, 2, 3, 4, 5]] {
      let limited = SentenceAudioCache(maxSamples: 4)
      _ = try await limited.audio(for: 0) { invalid }
      let replacement = try await limited.audio(for: 0) { [7] }
      precondition(replacement == [7])
    }
    for before in [true, false] {
      let cache = SentenceAudioCache()
      let cancelled = Task { @MainActor in
        if before { withUnsafeCurrentTask { $0?.cancel() } }
        return try await cache.audio(for: 10) {
          precondition(!before, "Started an obsolete render")
          withUnsafeCurrentTask { $0?.cancel() }
          return [10]
        }
      }
      do {
        _ = try await cancelled.value
        preconditionFailure("Returned cancelled audio")
      } catch is CancellationError {}
      let retry = try await cache.audio(for: 10) { [11] }
      precondition(retry == [11])
    }

    let inference = KokoroRun()
    await Task {
      await inference.cancellable {
        withUnsafeCurrentTask { $0?.cancel() }
        return []
      }
    }.value
    precondition(inference.cancelled, "A seek must interrupt inference")
    print("Voice packs, streaming, partial buffers and stale generations passed")
  }
}

// The portable suite has no iOS ONNX library. Observe the bridge call at that boundary.
// The task cancels itself synchronously and the test reads only after the task ends.
final class KokoroRun: @unchecked Sendable {
  private(set) var cancelled = false
  func cancel() { cancelled = true }
}
