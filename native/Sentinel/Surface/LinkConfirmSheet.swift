import SentinelKit
import SwiftUI

/// A tapped link in a reply opens nothing by itself (ISC-180): the scheme and host large, the full address below, and
/// it opens only on Open. Only an address `LinkPolicy` passes ever reaches this sheet.
struct LinkConfirmSheet: View {
    let url: URL
    let open: () -> Void
    let cancel: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(verbatim: "Open this address?")
                .font(.headline)
                .foregroundStyle(Palette.ink2)
                .accessibilityAddTraits(.isHeader)
            Text(verbatim: headline)
                .font(.title2.weight(.semibold))
                .foregroundStyle(Palette.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("link.host")
            Text(verbatim: url.absoluteString)
                .font(.footnote.monospaced())
                .foregroundStyle(Palette.ink2)
                .fixedSize(horizontal: false, vertical: true)
                .writingToolsBehavior(.disabled)
                .accessibilityIdentifier("link.address")
            Spacer(minLength: 0)
            HStack(spacing: Metric.buttonGap) {
                Button("Cancel", action: cancel)
                    .buttonStyle(OutlineCapsuleStyle(height: Metric.sheetButtonHeight))
                    .accessibilityIdentifier("link.cancel")
                Button("Open", action: open)
                    .buttonStyle(FillCapsuleStyle(height: Metric.sheetButtonHeight))
                    .accessibilityIdentifier("link.open")
            }
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Palette.surface.ignoresSafeArea())
        .presentationDetents([.medium])
        .presentationDragIndicator(.visible)
    }

    /// "https://example.com", or "mailto: name@example.com".
    private var headline: String {
        let scheme = url.scheme ?? ""
        if scheme == "mailto" { return "mailto: " + (URLComponents(url: url, resolvingAgainstBaseURL: false)?.path ?? "") }
        return "\(scheme)://\(url.host() ?? "")"
    }
}
