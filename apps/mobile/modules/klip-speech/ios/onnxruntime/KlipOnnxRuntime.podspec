# ONNX Runtime's prebuilt iOS framework, from Microsoft's NuGet package, for KlipSpeech.
#
# The CocoaPods pods (onnxruntime-c, onnxruntime-objc) download from download.onnxruntime.ai,
# which has failed TLS since November 2026, and their source repository is gone from GitHub.
# NuGet still has the same build: the package is signed by Microsoft Corporation and carries
# runtimes/ios/native/onnxruntime.xcframework.zip. CocoaPods checks the sha256 before using it.
#
# Not in KlipSpeech's ios/ itself: Expo's autolinking would install it as a local pod, which skips
# the download. app.json adds it to the Podfile (expo-build-properties' extraPods) instead.
Pod::Spec.new do |s|
  s.name           = 'KlipOnnxRuntime'
  s.version        = '1.30.0'
  s.summary        = "ONNX Runtime's iOS framework, from the Microsoft.ML.OnnxRuntime NuGet package."
  s.license        = { type: 'MIT', file: 'LICENSE' }
  s.author         = 'Microsoft'
  s.homepage       = 'https://www.nuget.org/packages/Microsoft.ML.OnnxRuntime/1.30.0'
  s.platforms      = { :ios => '15.1' }
  s.source         = {
    http: "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/#{s.version}/microsoft.ml.onnxruntime.#{s.version}.nupkg",
    type: 'zip',
    sha256: '30df119bd9164eaa187666d93147448fdd4a9a1a3caf83f1505daf7af2d1c5d2'
  }
  s.prepare_command = 'unzip -q runtimes/ios/native/onnxruntime.xcframework.zip && rm -rf runtimes'

  s.static_framework    = true
  s.vendored_frameworks = 'onnxruntime.xcframework'
  s.preserve_paths      = 'LICENSE', 'ThirdPartyNotices.txt'
  s.libraries           = 'c++'
  # As the onnxruntime-c pod links it.
  s.frameworks          = 'CoreFoundation', 'Foundation', 'Network', 'Security', 'SystemConfiguration', 'UIKit'
  s.weak_frameworks     = 'CoreML'
end
