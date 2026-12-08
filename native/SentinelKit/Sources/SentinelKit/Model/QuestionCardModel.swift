import Foundation

/// A "Your call" card (PLAN § 2.2, § 9, ISC-203): a decision Sentinel put to him. Never shaped like an approval:
/// no Approve or Deny, no inset of mono text, no countdown in the approval's style. Its options are chips.
public struct QuestionCardModel: Sendable, Equatable, Identifiable {
    public static let label = "Your call"
    public static let fromLine = "From Sentinel"
    public static let replyInWords = "Reply in Words"

    /// The card's feed id, which the answer names.
    public let id: Int
    public let prompt: String
    public let options: [QuestionOption]
    public let words: Bool
    public let expires: Date
    /// "Sentinel read outside content for this: web", when the turn that raised it read any.
    public let outsideLine: String?

    /// Nil unless the item is a question card with its fields.
    public init?(item: FeedItem) {
        guard item.kind == .question, let q = item.question else { return nil }
        id = item.id
        prompt = q.prompt
        options = q.options
        words = q.words
        expires = q.expires
        let outside = (item.outside ?? []).filter { !$0.isEmpty }
        outsideLine = outside.isEmpty ? nil : "Sentinel read outside content for this: \(outside.joined(separator: ", "))"
    }

    /// What the card says once he chose: "Chosen: Plan A".
    public static func chosen(_ label: String) -> String { "Chosen: \(label)" }

    /// Choosing an option: `POST /ask {answer: {question, value}}` with no text. Nil for a value the card does not offer.
    public func choose(_ value: String, clientID: String = ClientIDs.fresh()) -> OutgoingMessage? {
        guard options.contains(where: { $0.value == value }) else { return nil }
        return OutgoingMessage(answer: .init(question: id, value: value), clientID: clientID)
    }

    /// Reply in Words: his own text with `answer: {question}`. Nil when the card takes options only, or the text is empty.
    public func reply(_ text: String, clientID: String = ClientIDs.fresh()) -> OutgoingMessage? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard words, !trimmed.isEmpty else { return nil }
        return OutgoingMessage(answer: .init(question: id, value: nil), text: trimmed, clientID: clientID)
    }

    /// The label he chose, for the settled card; nil for a value the card does not offer.
    public func label(for value: String) -> String? {
        options.first { $0.value == value }?.label
    }
}
