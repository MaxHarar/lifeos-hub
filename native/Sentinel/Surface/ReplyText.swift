import SentinelKit
import SwiftUI

/// A reply drawn block by block from `ReplyRenderer` (PLAN § 9, ISC-139, ISC-177): each paragraph an
/// `AttributedString` built from plain pieces in code, never `AttributedString(markdown:)`, and a link only where
/// `LinkPolicy` passed. A tapped link opens nothing by itself: it goes to `LinkConfirmSheet` (ISC-180). Not selectable,
/// and Writing Tools are off (ISC-212). A reply over the render cap shows its start and Show All (ISC-179).
struct ReplyText: View {
    let session: AppSession
    let text: String

    @State private var showAll = false

    var body: some View {
        let reply = ReplyRenderer.render(text, showAll: showAll)
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(reply.blocks.enumerated()), id: \.offset) { _, block in
                blockView(block)
            }
            if reply.cut {
                Button {
                    showAll = true
                } label: {
                    Text(verbatim: "Show All")
                }
                .buttonStyle(QuietButtonStyle())
                .accessibilityIdentifier("reply.showAll")
            }
        }
        .font(.body)
        .foregroundStyle(Palette.ink)
        .tint(Palette.accentText)
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .doorText()
        .environment(\.openURL, OpenURLAction { url in
            if LinkPolicy.allows(url.absoluteString) { session.linkToConfirm = url }
            return .handled
        })
    }

    @ViewBuilder
    private func blockView(_ block: ReplyRenderer.Rendered) -> some View {
        switch block {
        case .paragraph(let a):
            Text(a)
        case .heading(let level, let a):
            Text(a).font(level <= 2 ? .title3.weight(.semibold) : .headline)
                .accessibilityAddTraits(.isHeader)
        case .code(let s):
            Text(verbatim: s)
                .font(.footnote.monospaced())
                .foregroundStyle(Palette.ink)
                .padding(Metric.insetPadding)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Palette.inset, in: RoundedRectangle(cornerRadius: Metric.insetCorner, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: Metric.insetCorner, style: .continuous).strokeBorder(Palette.line, lineWidth: Metric.hairline))
        case .bullets(let items):
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, a in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(verbatim: "•").foregroundStyle(Palette.ink2)
                        Text(a)
                    }
                }
            }
        case .numbers(let start, let items):
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(items.enumerated()), id: \.offset) { i, a in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(verbatim: "\(start + i).").monospacedDigit().foregroundStyle(Palette.ink2)
                        Text(a)
                    }
                }
            }
        case .quote(let a):
            Text(a)
                .foregroundStyle(Palette.ink2)
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Rectangle().fill(Palette.line).frame(width: 3) }
        case .rule:
            Rectangle().fill(Palette.line).frame(height: Metric.hairline)
        }
    }
}
