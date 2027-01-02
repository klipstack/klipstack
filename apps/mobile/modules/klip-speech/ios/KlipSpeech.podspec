Pod::Spec.new do |s|
  s.name           = 'KlipSpeech'
  s.version        = '1.0.0'
  s.summary        = 'Reads articles aloud on the device, with Pocket TTS and Kokoro.'
  s.description    = 'Reads articles aloud on the device: Pocket TTS on Core ML and Kokoro on ONNX Runtime, with lock-screen controls.'
  s.license        = 'AGPL-3.0-only'
  s.author         = 'Klipstack'
  s.homepage       = 'https://klipstack.com'
  s.platforms      = { :ios => '17.4' }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/klipstack/klipstack.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  spm_dependency(s, url: "https://github.com/FluidInference/FluidAudio.git",
    requirement: {kind: "revision", revision: "07346bf506b60968f88054d58d21e2e0fd66417a"}, products: ["FluidAudio"]) if defined?(spm_dependency)
  # Not Core ML: FluidAudio's Core ML Kokoro crashes in Apple's BNNS on iOS 26.4 and later
  # (FluidInference/FluidAudio#844, #889). ONNX Runtime runs it with its own CPU kernels.
  # KlipOnnxRuntime is ONNX Runtime's framework from NuGet (onnxruntime/KlipOnnxRuntime.podspec),
  # which app.json adds to the Podfile.
  s.dependency 'KlipOnnxRuntime', '1.30.0'

  s.frameworks = 'AVFoundation', 'MediaPlayer', 'Accelerate'
  s.source_files = '**/*.{h,m,mm,swift}'
  s.resource_bundles = { 'KlipSpeech' => ['Resources/*.json'] }
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
