import SentinelKit
import SwiftUI

/// Core's root view once unlocked: proof that the package works against a door. It shows what the door said,
/// through the same decoders and renderers the finished app uses, and in Debug sends one test message to the local
/// door and follows its stream. Door text is drawn with `Text(verbatim:)` or the reply renderer; nothing is
/// selectable and Writing Tools are off.
struct ProofView: View {
    let session: AppSession
    let proof: ProofState
    #if DEBUG
    /// Hostile on purpose: a script tag, a javascript: link and a right-to-left override must all come back as text.
    @State private var testText = "<script>alert(1)</script> [js](javascript:alert(1)) \u{202E}rtl **bold**"
    #endif

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                header
                if let notice = proof.notice {
                    Text(verbatim: notice).foregroundStyle(Color("Wait"))
                }
                section("Hub") {
                    line("Status", proof.health.status)
                    line("Build", proof.health.commit)
                    line("Voice", proof.health.voice ? "on" : "off")
                    line("Running", proof.health.busy ? "yes, \(proof.health.queued) waiting" : "nothing running")
                    line("API", proof.health.api.map(String.init) ?? "none (the 2026-12-06 door)")
                    line("Clock offset", String(format: "%+.1f s", proof.offset))
                }
                section("Feed") {
                    if let feed = proof.feed {
                        line("Cards", "\(feed.items.count)")
                        ForEach(feed.items.prefix(6)) { item in
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                Text(verbatim: kindName(item.kind)).font(.caption.monospaced()).foregroundStyle(Color("Ink2"))
                                Text(verbatim: VisibleText.prose(item.title)).lineLimit(2)
                            }
                        }
                    } else {
                        Text(verbatim: "Reading the feed…").foregroundStyle(Color("Ink2"))
                    }
                }
                section("Conversation, last \(proof.rows.count) rows") {
                    ForEach(proof.rows) { row in
                        RowProof(row: row)
                    }
                }
                #if DEBUG
                section("Test message (local door only)") {
                    TextField("Message", text: $testText, axis: .vertical)
                        .textFieldStyle(.roundedBorder)
                        .writingToolsBehavior(.disabled)
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("proof.text")
                    Button {
                        session.sendProofMessage(testText)
                    } label: {
                        Text(verbatim: "Send test message").font(.body.weight(.semibold)).frame(minHeight: 44)
                    }
                    .buttonStyle(FillButtonStyle())
                    .accessibilityIdentifier("proof.send")
                    if let live = proof.live {
                        let status = live.status()
                        if !status.isEmpty {
                            Text(verbatim: status).foregroundStyle(Color("Ink2")).accessibilityIdentifier("proof.status")
                        }
                        ReplyView(text: live.text)
                            .accessibilityIdentifier("proof.reply")
                        if let f = live.failure {
                            Text(verbatim: Notices.sendFailed(f)).foregroundStyle(Color("Fail"))
                        }
                    }
                }
                #endif
            }
            .padding(20)
            .frame(maxWidth: 720, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(Color("Ground").ignoresSafeArea())
        .foregroundStyle(Color("Ink"))
        .accessibilityIdentifier("proof.view")
    }

    private var header: some View {
        HStack(spacing: 12) {
            SentinelMark(size: 34)
            Text(verbatim: "Sentinel").font(.title2.weight(.semibold))
            Spacer()
            Button {
                session.endSession()
            } label: {
                Text(verbatim: "Lock").frame(minWidth: 44, minHeight: 44)
            }
            .accessibilityIdentifier("proof.lock")
        }
    }

    private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(verbatim: title).font(.headline).foregroundStyle(Color("AccentText"))
            content()
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color("Surface"), in: RoundedRectangle(cornerRadius: 14))
    }

    private func line(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(verbatim: label).foregroundStyle(Color("Ink2"))
            Spacer()
            Text(verbatim: VisibleText.prose(value)).multilineTextAlignment(.trailing)
        }
    }

    private func kindName(_ kind: CardKind) -> String {
        switch kind {
        case .reply: return "reply"
        case .interrupted: return "interrupted"
        case .error: return "error"
        case .approval: return "approval"
        case .brief: return "brief"
        case .alert: return "alert"
        case .question: return "question"
        case .unknown(let name): return "unknown: \(name)"
        }
    }
}

/// One thread row, styled by `RowStyle`: vigil rows as alert lines, replies through the reply renderer.
struct RowProof: View {
    let row: Row

    var body: some View {
        switch RowStyle.of(row) {
        case .mine:
            Text(verbatim: VisibleText.prose(row.text))
                .padding(10)
                .background(Color("Fill").opacity(0.18), in: RoundedRectangle(cornerRadius: 12))
                .frame(maxWidth: .infinity, alignment: .trailing)
        case .reply:
            ReplyView(text: row.text)
        case .event:
            Text(verbatim: VisibleText.prose(row.text)).font(.footnote).foregroundStyle(Color("Ink2"))
        case .alert:
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: "bell").foregroundStyle(Color("Wait"))
                Text(verbatim: "Alert").font(.footnote.weight(.semibold))
                Text(verbatim: VisibleText.prose(row.text)).font(.footnote)
            }
        }
    }
}

/// A reply drawn block by block from `ReplyRenderer`: styled runs built in code, links only where LinkPolicy passed.
/// A tapped link opens nothing by itself: the address is shown in full and opens only on Open (ISC-180).
struct ReplyView: View {
    let text: String
    @State private var showAll = false
    @State private var pendingLink: URL?
    /// The system's action, read outside the override below, so Open does not come back to the dialog.
    @Environment(\.openURL) private var systemOpen

    var body: some View {
        let reply = ReplyRenderer.render(text, showAll: showAll)
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(reply.blocks.enumerated()), id: \.offset) { _, block in
                blockView(block)
            }
            if reply.cut {
                Button("Show All") { showAll = true }
            }
        }
        .writingToolsBehavior(.disabled)
        .environment(\.openURL, OpenURLAction { url in
            pendingLink = LinkPolicy.allows(url.absoluteString) ? url : nil
            return .handled
        })
        .confirmationDialog("Open this address?", isPresented: Binding(get: { pendingLink != nil }, set: { if !$0 { pendingLink = nil } }),
                            titleVisibility: .visible, presenting: pendingLink) { url in
            Button("Open") { if LinkPolicy.allows(url.absoluteString) { systemOpen(url) } }
            Button("Cancel", role: .cancel) {}
        } message: { url in
            Text(verbatim: url.absoluteString)
        }
    }

    @ViewBuilder
    private func blockView(_ block: ReplyRenderer.Rendered) -> some View {
        switch block {
        case .paragraph(let a): Text(a)
        case .heading(_, let a): Text(a).font(.headline)
        case .code(let s):
            Text(verbatim: s).font(.callout.monospaced()).padding(8)
                .background(Color("Ground"), in: RoundedRectangle(cornerRadius: 8))
        case .bullets(let items):
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, a in
                    HStack(alignment: .firstTextBaseline, spacing: 6) { Text(verbatim: "•"); Text(a) }
                }
            }
        case .numbers(let start, let items):
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(items.enumerated()), id: \.offset) { i, a in
                    HStack(alignment: .firstTextBaseline, spacing: 6) { Text(verbatim: "\(start + i).").monospacedDigit(); Text(a) }
                }
            }
        case .quote(let a):
            Text(a).padding(.leading, 10).overlay(alignment: .leading) { Rectangle().fill(Color("Ink2")).frame(width: 3) }
        case .rule:
            Divider()
        }
    }
}
