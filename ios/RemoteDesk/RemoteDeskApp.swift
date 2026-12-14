// Remote Desk for iPhone/iPad: opens the Remote Desk host page full screen.
import SwiftUI

@main
struct RemoteDeskApp: App {
    var body: some Scene {
        WindowGroup { RootView() }
    }
}

struct RootView: View {
    // The hub shows the list of computers. A direct address (Tailscale or Wi-Fi) can be typed instead.
    @AppStorage("hubAddress") private var address = "https://desk.techistbd.com"
    @State private var editing = false

    var body: some View {
        if let url = hostURL(address), !editing {
            ViewerView(url: url) { editing = true }
        } else {
            SetupView(address: address) { newAddress in
                address = newAddress
                editing = false
            }
        }
    }
}

/// Turns what the user typed into a URL. "100.1.2.3:8790" becomes "http://100.1.2.3:8790".
func hostURL(_ text: String) -> URL? {
    var s = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if s.isEmpty { return nil }
    if !s.lowercased().hasPrefix("http://") && !s.lowercased().hasPrefix("https://") { s = "http://" + s }
    guard let url = URL(string: s), let host = url.host, !host.isEmpty else { return nil }
    return url
}
