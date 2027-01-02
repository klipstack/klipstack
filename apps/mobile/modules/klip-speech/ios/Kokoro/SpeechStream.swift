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
