#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// Cancellation belongs to one inference, never the shared session.
@interface KokoroRun : NSObject
- (void)cancel;
@end

/// One ONNX Runtime session of Kokoro on the CPU, through ONNX Runtime's C++ API, which Swift
/// can't import. Not thread-safe.
@interface KokoroOnnx : NSObject

- (nullable instancetype)initWithModelPath:(NSString *)path
                                   threads:(int)threads
                                     error:(NSError **)error NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

/// Kokoro's `waveform` (float samples) for `input_ids` (int64), `style` (float) and `speed`.
- (nullable NSData *)waveformForIds:(NSData *)ids
                              style:(NSData *)style
                              speed:(float)speed
                                run:(KokoroRun *)run
                              error:(NSError **)error NS_SWIFT_NAME(waveform(ids:style:speed:run:));

@end

NS_ASSUME_NONNULL_END
