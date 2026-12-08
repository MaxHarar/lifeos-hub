import SentinelKit
import SwiftUI

/// Said once, at the first Approve in a run of the app (PLAN § 9, ISC-148): what will happen, in the app's words.
/// The hub's address opens only from this sheet's own button, through the system's `openURL`, so the default
/// browser handles it; there is no web view and no in-app sign-in sheet.
struct BrowserApproveNote: View {
    let open: () -> Void
    let cancel: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            HStack(spacing: 8) {
                Image(systemName: "safari")
                    .font(.title3)
                    .foregroundStyle(Palette.accent)
                    .accessibilityHidden(true)
                Text(verbatim: ApproveRoute.browserLabel)
                    .font(.title2.weight(.semibold))
                    .foregroundStyle(Palette.ink)
                    .accessibilityAddTraits(.isHeader)
            }
            Text(verbatim: ApproveRoute.browserNote)
                .font(.body)
                .foregroundStyle(Palette.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("browserNote.words")
            Spacer(minLength: 0)
            HStack(spacing: Metric.buttonGap) {
                Button("Cancel", action: cancel)
                    .buttonStyle(OutlineCapsuleStyle(height: Metric.sheetButtonHeight))
                    .accessibilityIdentifier("browserNote.cancel")
                Button("Open Hub", action: open)
                    .buttonStyle(FillCapsuleStyle(height: Metric.sheetButtonHeight))
                    .accessibilityIdentifier("browserNote.open")
            }
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Palette.surface.ignoresSafeArea())
        .presentationDetents([.medium])
        .presentationDragIndicator(.visible)
    }
}
