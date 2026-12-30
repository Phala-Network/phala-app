// SpeechAnalyzer for `lib.rs`. Apple: "transcription is entirely on the device".
// Nothing here falls back to the older recognizer, which may send sound to Apple.
import AVFAudio
import Speech

/// The numbers of `State` in `lib.rs`, which has them in this order.
private let ready: Int32 = 0
private let missing: Int32 = 1
private let unavailable: Int32 = 2

private struct NoSpeech: Error {}

@available(iOS 26.0, macOS 26.0, *)
private func transcriber(_ language: String) async throws -> SpeechTranscriber {
    guard SpeechTranscriber.isAvailable,
        let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: language))
    else { throw NoSpeech() }
    return SpeechTranscriber(locale: locale, preset: .transcription)
}

@available(iOS 26.0, macOS 26.0, *)
private func text(_ language: String, _ samples: [Int16], _ rate: Int32) async throws -> String {
    let transcriber = try await transcriber(language)
    guard let spoken = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(rate), channels: 1, interleaved: true),
        let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber], considering: spoken),
        let sound = AVAudioPCMBuffer(pcmFormat: spoken, frameCapacity: AVAudioFrameCount(samples.count)),
        let channel = sound.int16ChannelData?[0]
    else { throw NoSpeech() }
    samples.withUnsafeBufferPointer { samples in
        guard let first = samples.baseAddress else { return }
        channel.update(from: first, count: samples.count)
    }
    sound.frameLength = AVAudioFrameCount(samples.count)
    let input = AnalyzerInput(buffer: try converted(sound, to: format))
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    let results = Task {
        var text = ""
        for try await result in transcriber.results { text += String(result.text.characters) }
        return text
    }
    let (inputs, feed) = AsyncStream.makeStream(of: AnalyzerInput.self)
    feed.yield(input)
    feed.finish()
    if let end = try await analyzer.analyzeSequence(inputs) {
        try await analyzer.finalizeAndFinish(through: end)
    } else {
        await analyzer.cancelAndFinishNow()
    }
    return try await results.value
}

private func converted(_ sound: AVAudioPCMBuffer, to format: AVAudioFormat) throws -> AVAudioPCMBuffer {
    if sound.format == format { return sound }
    let length = Double(sound.frameLength) * format.sampleRate / sound.format.sampleRate
    guard let converter = AVAudioConverter(from: sound.format, to: format),
        let result = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(length.rounded(.up)) + 1024)
    else { throw NoSpeech() }
    var given = false
    var failure: NSError?
    converter.convert(to: result, error: &failure) { _, status in
        status.pointee = given ? .endOfStream : .haveData
        given = true
        return status.pointee == .haveData ? sound : nil
    }
    if let failure { throw failure }
    return result
}

@_cdecl("phala_speech_state")
public func speechState(_ language: UnsafePointer<CChar>, _ context: UnsafeMutableRawPointer, _ answer: @escaping @convention(c) (UnsafeMutableRawPointer, Int32, UnsafePointer<CChar>?) -> Void) {
    let language = String(cString: language)
    guard #available(iOS 26.0, macOS 26.0, *) else { return answer(context, unavailable, nil) }
    Task {
        guard let transcriber = try? await transcriber(language) else { return answer(context, unavailable, nil) }
        switch await AssetInventory.status(forModules: [transcriber]) {
        case .installed: answer(context, ready, nil)
        case .supported, .downloading: answer(context, missing, nil)
        default: answer(context, unavailable, nil)
        }
    }
}

/// Gets the language from Apple. Zero is success, as for the next.
@_cdecl("phala_speech_prepare")
public func speechPrepare(_ language: UnsafePointer<CChar>, _ context: UnsafeMutableRawPointer, _ answer: @escaping @convention(c) (UnsafeMutableRawPointer, Int32, UnsafePointer<CChar>?) -> Void) {
    let language = String(cString: language)
    guard #available(iOS 26.0, macOS 26.0, *) else { return answer(context, 1, nil) }
    Task {
        do {
            let transcriber = try await transcriber(language)
            try await AssetInventory.assetInstallationRequest(supporting: [transcriber])?.downloadAndInstall()
            answer(context, 0, nil)
        } catch { answer(context, 1, String(describing: error)) }
    }
}

@_cdecl("phala_speech_transcribe")
public func speechTranscribe(_ language: UnsafePointer<CChar>, _ samples: UnsafePointer<Int16>, _ count: Int, _ rate: Int32, _ context: UnsafeMutableRawPointer, _ answer: @escaping @convention(c) (UnsafeMutableRawPointer, Int32, UnsafePointer<CChar>?) -> Void) {
    let language = String(cString: language)
    let samples = Array(UnsafeBufferPointer(start: samples, count: count))
    guard #available(iOS 26.0, macOS 26.0, *) else { return answer(context, 1, nil) }
    Task {
        do { answer(context, 0, try await text(language, samples, rate)) }
        catch { answer(context, 1, String(describing: error)) }
    }
}
