#import "KokoroOnnx.h"

#include <memory>
#include <onnxruntime/onnxruntime_cxx_api.h>

static NSError *KokoroOnnxError(const Ort::Exception &e) {
  return [NSError errorWithDomain:@"KokoroOnnx"
                             code:e.GetOrtErrorCode()
                         userInfo:@{NSLocalizedDescriptionKey : @(e.what())}];
}

@implementation KokoroRun {
  @public
  Ort::RunOptions options;
}

- (void)cancel {
  // ONNX allows termination from another thread. If it fails, Narrator still
  // discards the result of the obsolete generation.
  Ort::Status status(Ort::GetApi().RunOptionsSetTerminate(options));
}
@end

@implementation KokoroOnnx {
  std::unique_ptr<Ort::Env> _env;
  std::unique_ptr<Ort::Session> _session;
}

- (nullable instancetype)initWithModelPath:(NSString *)path
                                   threads:(int)threads
                                     error:(NSError **)error {
  if (!(self = [super init])) return nil;
  try {
    _env = std::make_unique<Ort::Env>(ORT_LOGGING_LEVEL_WARNING, "Kokoro");
    Ort::SessionOptions options;
    options.SetIntraOpNumThreads(threads);
    options.SetGraphOptimizationLevel(GraphOptimizationLevel::ORT_ENABLE_ALL);
    _session = std::make_unique<Ort::Session>(*_env, path.fileSystemRepresentation, options);
  } catch (const Ort::Exception &e) {
    if (error) *error = KokoroOnnxError(e);
    return nil;
  }
  return self;
}

- (nullable NSData *)waveformForIds:(NSData *)ids
                              style:(NSData *)style
                              speed:(float)speed
                                run:(KokoroRun *)run
                              error:(NSError **)error {
  try {
    auto memory = Ort::MemoryInfo::CreateCpu(OrtArenaAllocator, OrtMemTypeDefault);
    size_t idCount = ids.length / sizeof(int64_t);
    size_t styleCount = style.length / sizeof(float);
    int64_t idsShape[] = {1, static_cast<int64_t>(idCount)};
    int64_t styleShape[] = {1, static_cast<int64_t>(styleCount)};
    int64_t speedShape[] = {1};
    Ort::Value inputs[] = {
        Ort::Value::CreateTensor<int64_t>(memory, (int64_t *)ids.bytes, idCount, idsShape, 2),
        Ort::Value::CreateTensor<float>(memory, (float *)style.bytes, styleCount, styleShape, 2),
        Ort::Value::CreateTensor<float>(memory, &speed, 1, speedShape, 1),
    };
    const char *inputNames[] = {"input_ids", "style", "speed"};
    const char *outputNames[] = {"waveform"};
    auto outputs = _session->Run(run->options, inputNames, inputs, 3, outputNames, 1);
    const Ort::Value &waveform = outputs.front();
    size_t count = waveform.GetTensorTypeAndShapeInfo().GetElementCount();
    return [NSData dataWithBytes:waveform.GetTensorData<float>() length:count * sizeof(float)];
  } catch (const Ort::Exception &e) {
    if (error) *error = KokoroOnnxError(e);
    return nil;
  }
}

@end
