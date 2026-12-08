import AVFoundation

/// The audio session around talking and spoken replies (PLAN § 10). The recorder and the player live in the
/// package; the iPhone's session category, and the microphone question, live here.
enum AudioSessionIOS {
    /// Asks for the microphone the first time; false when the answer is no.
    static func microphoneAllowed() async -> Bool {
        #if os(iOS)
        switch AVAudioApplication.shared.recordPermission {
        case .granted: return true
        case .denied: return false
        default: return await AVAudioApplication.requestRecordPermission()
        }
        #else
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: return true
        case .notDetermined: return await AVCaptureDevice.requestAccess(for: .audio)
        default: return false
        }
        #endif
    }

    /// Recording: play and record, through the speaker rather than the earpiece.
    static func beginRecording() throws {
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker])
        try session.setActive(true)
        #endif
    }

    /// A spoken reply: the same category as recording (PLAN § 10), so a press of Talk while a reply plays needs no
    /// category change; the spoken-audio mode pauses other audio for it.
    static func beginPlayback() throws {
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .spokenAudio, options: [.defaultToSpeaker])
        try session.setActive(true)
        #endif
    }

    static func end() {
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif
    }
}
