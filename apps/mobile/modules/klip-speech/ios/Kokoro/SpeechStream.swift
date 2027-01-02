/// Group Pocket's 80 ms frames into playback buffers. A seek invalidates the
/// generation, including any final partial buffer from the previous sentence.
struct SpeechStream {
  let generation: Int
  private var samples: [Float] = []

  init(generation: Int) {
    self.generation = generation
  }

  mutating func append(_ frame: [Float], generation current: Int) -> [Float]? {
    guard current == generation else { return nil }
    samples += frame
    return samples.count >= 3840 ? finish(generation: current) : nil
  }

  mutating func finish(generation current: Int) -> [Float]? {
    guard current == generation, !samples.isEmpty else { return nil }
    defer { samples = [] }
    return samples
  }
}

/// One cache per script, so an index always means the same text, language and voice.
/// Keep up to 90 seconds of unpitched 24 kHz mono Float audio (8.64 MB) in memory.
@MainActor
final class SentenceAudioCache {
  private let maxSamples: Int
  private var entries: [(index: Int, samples: [Float])] = []
  private var count = 0

  nonisolated init(maxSamples: Int = 90 * 24_000) {
    self.maxSamples = maxSamples
  }

  func audio(for index: Int, render: () async throws -> [Float]) async throws -> [Float] {
    try Task.checkCancellation()
    if let hit = entries.firstIndex(where: { $0.index == index }) {
      let entry = entries.remove(at: hit)
      entries.append(entry)
      return entry.samples
    }

    let samples = try await render()
    try Task.checkCancellation()
    guard !samples.isEmpty, samples.count <= maxSamples else { return samples }
    while count + samples.count > maxSamples {
      count -= entries.removeFirst().samples.count
    }
    entries.append((index, samples))
    count += samples.count
    return samples
  }
}

extension KokoroRun {
  func cancellable(_ render: () async throws -> [Float]) async rethrows -> [Float] {
    try await withTaskCancellationHandler(operation: render, onCancel: { self.cancel() })
  }
}
