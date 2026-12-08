import SentinelKit
import SwiftUI

/// A question Sentinel raised (PLAN § 9, ISC-203): "Your call" in the wait colour, "From Sentinel" under it, the
/// outside line when the door sent one, the prompt, and the options as capsule chips in a wrapping row, never in the
/// places of Deny and Approve. A chip sends the option's value; Reply in Words addresses the composer to the question.
struct QuestionCardView: View {
    let session: AppSession
    let item: FeedItem
    let question: QuestionCardModel
    let zoom: Namespace.ID

    var body: some View {
        QuestionBody(session: session, item: item, question: question, inCard: true)
            .padding(Metric.cardPadding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .cardGround(.plain)
            .contentShape(RoundedRectangle(cornerRadius: Metric.cardCorner, style: .continuous))
            .onTapGesture { session.open(item) }
            .modifier(ZoomSource(id: ZoomID.of(item), zoom: zoom))
            .contextMenu {
                Button("Dismiss", systemImage: "xmark") { session.dismiss(item) }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("question.card.\(item.id)")
    }
}

/// The question opened as its task: the same content on the page.
struct QuestionTaskView: View {
    let session: AppSession
    let cardID: Int
    let wide: Bool

    var body: some View {
        let model = session.surface?.model
        let item = model?.closed[cardID] == nil ? model?.item(cardID) : nil
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if let item, let question = QuestionCardModel(item: item) {
                    QuestionBody(session: session, item: item, question: question, inCard: false)
                } else if let closed = model?.closed[cardID] {
                    ClosedLine(closed: closed)
                } else {
                    Text(verbatim: AppModel.Closing.cleared.words())
                        .font(.body)
                        .foregroundStyle(Palette.ink2)
                }
            }
            .padding(.vertical, 16)
            .readingColumn(regular: wide)
        }
        .background(Palette.ground.ignoresSafeArea())
        .safeAreaBar(edge: .top) { TaskBar(session: session, wide: wide) { EmptyView() } }
        .safeAreaBar(edge: .bottom) { Composer(session: session) }
        .accessibilityIdentifier("question.task")
    }
}

struct QuestionBody: View {
    let session: AppSession
    let item: FeedItem
    let question: QuestionCardModel
    let inCard: Bool

    var body: some View {
        let look = CardLook.of(.question)
        VStack(alignment: .leading, spacing: 8) {
            CardHead(look: look, time: item.ts, dismiss: inCard ? { session.dismiss(item) } : nil)
            Text(verbatim: QuestionCardModel.fromLine)
                .font(.footnote)
                .foregroundStyle(Palette.accentText)
                .accessibilityIdentifier("question.from")
            if let outside = question.outsideLine {
                Text(verbatim: outside)
                    .font(.footnote)
                    .foregroundStyle(Palette.ink2)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("question.outside")
            }
            Text(verbatim: question.prompt)
                .font(.body)
                .foregroundStyle(Palette.ink)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.bottom, 4)
            FlowLayout(spacing: 8) {
                ForEach(question.options, id: \.value) { option in
                    Button {
                        session.choose(question, value: option.value)
                    } label: {
                        Text(verbatim: option.label)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Palette.ink)
                            .multilineTextAlignment(.leading)
                            .padding(.horizontal, 14)
                            .frame(minHeight: Metric.buttonHeight)
                            .background(Palette.inset, in: Capsule())
                            .overlay(Capsule().strokeBorder(Palette.line, lineWidth: Metric.hairline))
                            .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(session.turnRunning)
                    .opacity(session.turnRunning ? 0.4 : 1)
                    .accessibilityLabel(option.label)
                    .accessibilityHint("Sends this choice to Sentinel.")
                    .accessibilityIdentifier("question.chip")
                }
            }
            if question.words {
                Button {
                    session.replyInWords(question)
                } label: {
                    Text(verbatim: QuestionCardModel.replyInWords)
                }
                .buttonStyle(QuietButtonStyle())
                .accessibilityIdentifier("question.replyInWords")
            }
        }
        .doorText()
    }
}
