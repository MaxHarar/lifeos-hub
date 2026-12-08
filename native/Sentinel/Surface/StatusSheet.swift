import SentinelKit
import SwiftUI

/// Status and settings (DESIGN.md § 15, § 12): what the hub is doing and when it last answered, how approvals work on
/// today's door, the three settings, and Lock Now. Opened from the ring in the top bar.
struct StatusSheet: View {
    let session: AppSession
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    HStack(spacing: 12) {
                        StatusRing(look: StatusRing.Look(session.ring), size: 28)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: "Sentinel").font(.headline)
                            Text(verbatim: session.status.isEmpty ? "Connected" : session.status)
                                .font(.subheadline)
                                .foregroundStyle(Palette.ink2)
                                .accessibilityIdentifier("status.words")
                        }
                    }
                    .padding(.vertical, 4)
                    .accessibilityElement(children: .combine)
                    LabeledContent("Hub") {
                        Text(verbatim: session.hubName)
                    }
                    if let last = session.lastAnswered {
                        LabeledContent("Last answered") {
                            Text(verbatim: ClockText.time(last)).monospacedDigit()
                        }
                    }
                }
                Section {
                    Text(verbatim: ApproveRoute.browserStatus)
                        .font(.subheadline)
                        .foregroundStyle(Palette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                } header: {
                    Text(verbatim: "Approvals")
                } footer: {
                    Text(verbatim: "Deny and Stop work from this \(ThisDevice.word).")
                }
                Section {
                    Toggle(isOn: Binding(get: { session.tapToTalk }, set: { session.tapToTalk = $0 })) {
                        Text(verbatim: "Tap to Talk")
                    }
                    .accessibilityIdentifier("status.tapToTalk")
                    if session.capability?.voice == true {
                        Toggle(isOn: Binding(get: { session.speakReplies }, set: { session.speakReplies = $0 })) {
                            Text(verbatim: "Speak replies")
                        }
                        .accessibilityIdentifier("status.speakReplies")
                    }
                    if ThisDevice.isPhone {
                        Toggle(isOn: Binding(get: { session.hapticsOn }, set: { session.hapticsOn = $0 })) {
                            Text(verbatim: "Haptics")
                        }
                        .accessibilityIdentifier("status.haptics")
                    }
                } header: {
                    Text(verbatim: "Settings")
                } footer: {
                    Text(verbatim: "With Tap to Talk, one tap starts listening and a second sends. It is always on while VoiceOver or Switch Control is on.")
                }
                Section {
                    Button(role: .destructive) {
                        dismiss()
                        session.endSession()
                    } label: {
                        Text(verbatim: "Lock Now")
                    }
                    .accessibilityIdentifier("status.lockNow")
                } footer: {
                    Text(verbatim: "Sentinel \(Self.version)")
                }
            }
            .scrollContentBackground(.hidden)
            .background(Palette.ground.ignoresSafeArea())
            .navigationTitle(Text(verbatim: "Status"))
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .accessibilityIdentifier("status.done")
                }
            }
        }
        .tint(Palette.accentText)
        .accessibilityIdentifier("status.sheet")
    }

    static var version: String {
        let info = Bundle.main.infoDictionary
        let short = info?["CFBundleShortVersionString"] as? String ?? "0"
        let build = info?["CFBundleVersion"] as? String ?? "0"
        return "\(short) (\(build))"
    }
}
