import Foundation

@main
struct SpeechTest {
  static func main() {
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
    print("Voice packs, streaming, partial buffers and stale generations passed")
  }
}
