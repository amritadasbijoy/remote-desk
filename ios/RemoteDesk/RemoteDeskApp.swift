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
    // It starts with the address from ios/hub.local. Without one the app asks for an address first.
    @AppStorage("hubAddress") private var address = Bundle.main.object(forInfoDictionaryKey: "HubAddress") as? String ?? ""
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

/// Turns what the user typed into a URL. A site name gets https: "desk.example.com" becomes "https://desk.example.com".
/// A number address or a name on the home network gets http: "100.1.2.3:8790" becomes "http://100.1.2.3:8790".
func hostURL(_ text: String) -> URL? {
    var s = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if s.isEmpty { return nil }
    if !s.lowercased().hasPrefix("http://") && !s.lowercased().hasPrefix("https://") {
        let name = s.prefix { $0 != ":" && $0 != "/" }.lowercased()
        let local = s.hasPrefix("[") || !name.contains(".") || name.hasSuffix(".local") || name.allSatisfy { $0.isNumber || $0 == "." }
        s = (local ? "http://" : "https://") + s
    }
    guard let url = URL(string: s), let host = url.host, !host.isEmpty else { return nil }
    return url
}
