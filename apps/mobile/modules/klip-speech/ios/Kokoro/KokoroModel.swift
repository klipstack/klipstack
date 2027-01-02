import Foundation

/// Kokoro-82M on ONNX Runtime's CPU kernels: phoneme ids and a voice's style in, 24 kHz mono
/// samples out. Not thread-safe: `SpeechEngine` calls it from one queue.
final class KokoroModel {
  static let sampleRate = 24_000.0

  private let onnx: KokoroOnnx
  private let vocab: KokoroAneVocab

  /// - Parameter threads: ONNX Runtime's intra-op threads. Two, for the phone's two fast cores.
  init(model: URL, vocab: KokoroAneVocab, threads: Int = 2) throws {
    onnx = try KokoroOnnx(modelPath: model.path, threads: Int32(threads))
    self.vocab = vocab
  }

  /// Speech for one piece of phonemes (510 at most), at Kokoro's own speed control.
  func speak(_ phonemes: String, voice: VoicePack, run: KokoroRun, speed: Float = 1) throws -> [Float] {
    let ids = try vocab.encode(phonemes).map(Int64.init)
    let style = voice.style(forPhonemes: KokoroAneVocab.phonemeLength(phonemes))
    let waveform = try onnx.waveform(
      ids: ids.withUnsafeBytes { Data($0) }, style: style.withUnsafeBytes { Data($0) },
      speed: speed, run: run)
    return waveform.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
  }
}

/// A Kokoro voice: one 256-float style per phoneme count (1 to 510), picked by the length of what
/// it says, as Kokoro's own pipeline picks it.
final class VoicePack {
  private static let width = 256
  private let styles: [Float]

  init(url: URL) throws {
    let data = try Data(contentsOf: url)
    styles = data.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
    guard styles.count >= Self.width, styles.count % Self.width == 0 else {
      throw TTSError.processingFailed("Unreadable voice \(url.lastPathComponent)")
    }
  }

  func style(forPhonemes count: Int) -> [Float] {
    let rows = styles.count / Self.width
    let row = min(max(count, 0), rows - 1)
    return Array(styles[(row * Self.width)..<((row + 1) * Self.width)])
  }
}
