// AVSpeechSynthesizer for `voices.rs`. Apple: "Speech generation occurs on device
// and isn't sent to a server for processing", and of the voices of other apps:
// "Network access isn't allowed in speech synthesizers."
import AVFAudio
#if os(iOS)
import MediaPlayer
#endif

private struct Utterance: Decodable {
    let text: String
    let language: String
}

private struct NoVoice: Error {}
private struct Interrupted: Error {}

private func primary(_ tag: String) -> String {
    tag.lowercased().split { $0 == "-" || $0 == "_" }.first.map(String.init) ?? ""
}

/// All but the joke voices, which Apple lists among the others.
private func voices() -> [AVSpeechSynthesisVoice] {
    AVSpeechSynthesisVoice.speechVoices().filter { voice in
        if #available(iOS 17.0, macOS 14.0, *) { return !voice.voiceTraits.contains(.isNoveltyVoice) }
        return true
    }
}

/// The system's own for the user's region, else for the language. A voice of
/// another app speaks only a language that Apple has none for.
private func voice(for language: String) -> AVSpeechSynthesisVoice? {
    let regions = (Locale.preferredLanguages + ["en-US", "zh-CN"]).compactMap { tag -> String? in
        guard primary(tag) == language, let region = Locale(identifier: tag).regionCode else { return nil }
        return "\(language)-\(region)"
    }
    let fitting = voices().filter { primary($0.language) == language }
    let own = fitting.filter { $0.identifier.hasPrefix("com.apple.") }
    let choice = own.isEmpty ? fitting : own
    for region in regions {
        // The one that the system has for a region comes before the others of it.
        let standard = AVSpeechSynthesisVoice(language: region)
        if let standard, choice.contains(where: { $0.identifier == standard.identifier }) { return standard }
        if let other = choice.first(where: { $0.language == region }) { return other }
    }
    return choice.first
}

/// A multiple of the voice's own speed. Apple gives no scale for its rates. Chromium measured
/// the highest as four times the default one: https://chromium.googlesource.com/chromium/src/+/main/content/browser/speech/tts_mac.mm
/// Below the default one the voices of a Mac go down in steps, and less than the rate does:
/// 0.45 and 0.375 are 0.91 times as fast as 0.5, and 0.3 and 0.25 are 0.77 times as fast.
/// So this fits 0.75, the one choice below 1. Another needs a measurement of its own.
private func rate(for speed: Float) -> Float {
    let own = AVSpeechUtteranceDefaultSpeechRate
    return speed < 1 ? own * (1 - 1.8 * (1 - speed)) : min(own + (AVSpeechUtteranceMaximumSpeechRate - own) * (speed - 1) / 3, AVSpeechUtteranceMaximumSpeechRate)
}

/// Reads one list at a time. All of it runs on the main thread, in the order of the calls.
private final class Reader: NSObject, AVSpeechSynthesizerDelegate {
    static let shared = Reader()
    /// Apart from the reader, which is made for the first reading and not with the app.
    static var speed: Float = 1

    private let synthesizer = AVSpeechSynthesizer()
    private var rest: ArraySlice<Utterance> = []
    private var current: AVSpeechUtterance?
    private var done: ((Error?) -> Void)?

    override private init() {
        super.init()
        synthesizer.delegate = self
        #if os(iOS)
        listen()
        #endif
    }

    func read(_ utterances: [Utterance], done: @escaping (Error?) -> Void) {
        end(nil)
        rest = utterances[...]
        self.done = done
        #if os(iOS)
        do { try takeSound() } catch { return end(error) }
        #endif
        next()
    }

    /// Ends the reading, if there is one, and is silent when it returns.
    func end(_ error: Error?) {
        guard let done else { return }
        self.done = nil
        rest = []
        current = nil
        synthesizer.stopSpeaking(at: .immediate)
        #if os(iOS)
        giveSoundBack()
        #endif
        done(error)
    }

    private func next() {
        guard let utterance = rest.popFirst() else { return end(nil) }
        guard let voice = voice(for: primary(utterance.language)) else { return end(NoVoice()) }
        let spoken = AVSpeechUtterance(string: utterance.text)
        spoken.voice = voice
        spoken.rate = rate(for: Reader.speed)
        current = spoken
        synthesizer.speak(spoken)
    }

    func speechSynthesizer(_: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        DispatchQueue.main.async { if utterance === self.current { self.next() } }
    }

    func speechSynthesizer(_: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        DispatchQueue.main.async { if utterance === self.current { self.end(Interrupted()) } }
    }

    #if os(iOS)
    /// As podcast apps do: heard in silent mode and with the screen off, and other sound pauses.
    private func takeSound() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback, mode: .spokenAudio)
        try session.setActive(true)
        // The buttons of headphones and of the lock screen stop the reading. It shows nothing of the chat.
        MPNowPlayingInfoCenter.default().nowPlayingInfo = [
            MPMediaItemPropertyTitle: Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "",
        ]
        enableButtons(true)
    }

    private func giveSoundBack() {
        enableButtons(false)
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private var buttons: [MPRemoteCommand] {
        let center = MPRemoteCommandCenter.shared()
        return [center.pauseCommand, center.stopCommand, center.togglePlayPauseCommand]
    }

    private func enableButtons(_ on: Bool) {
        for button in buttons { button.isEnabled = on }
    }

    private func listen() {
        for button in buttons {
            button.isEnabled = false
            button.addTarget { [weak self] _ in
                self?.end(nil)
                return .success
            }
        }
        let center = NotificationCenter.default
        center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            if type == AVAudioSession.InterruptionType.began.rawValue { self?.end(Interrupted()) }
        }
        // Without its headphones the reading is not for everyone in the room.
        center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] note in
            let reason = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
            if reason == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue { self?.end(nil) }
        }
    }
    #endif
}

/// The languages with a voice, with commas between them.
@_cdecl("phala_voices_languages")
public func voicesLanguages(_ context: UnsafeMutableRawPointer, _ answer: @escaping @convention(c) (UnsafeMutableRawPointer, Int32, UnsafePointer<CChar>?) -> Void) {
    // The first call of a run may take a while.
    DispatchQueue.global().async {
        answer(context, 0, Set(voices().map(\.language)).sorted().joined(separator: ","))
    }
}

/// `utterances` is JSON. Zero when all was said or the reading was stopped.
@_cdecl("phala_voices_speak")
public func voicesSpeak(_ utterances: UnsafePointer<CChar>, _ context: UnsafeMutableRawPointer, _ answer: @escaping @convention(c) (UnsafeMutableRawPointer, Int32, UnsafePointer<CChar>?) -> Void) {
    let json = Data(String(cString: utterances).utf8)
    DispatchQueue.main.async {
        guard let list = try? JSONDecoder().decode([Utterance].self, from: json) else { return answer(context, 1, "not a list") }
        Reader.shared.read(list) { error in
            answer(context, error == nil ? 0 : 1, error.map { String(describing: $0) } ?? "")
        }
    }
}

/// Holds from the next utterance on.
@_cdecl("phala_voices_set_speed")
public func voicesSetSpeed(_ speed: Float) {
    DispatchQueue.main.async { Reader.speed = speed }
}

@_cdecl("phala_voices_stop")
public func voicesStop() {
    DispatchQueue.main.async { Reader.shared.end(nil) }
}
