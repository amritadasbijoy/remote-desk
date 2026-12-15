import SwiftUI
import WebKit

/// Shows the host page full screen. If it cannot load, offers Retry and Change address.
struct ViewerView: View {
    let url: URL
    let onChangeAddress: () -> Void
    @State private var problem: String?
    @State private var reload = 0
    @State private var loading = true
    @State private var expiry = expiringSoon()
    @AppStorage("expirySeen") private var expirySeen = 0.0 // when OK was last tapped: the reminder then waits 12 hours

    var body: some View {
        ZStack {
            Color.black
            HostPage(url: url, reload: reload) { problem = $0; loading = false }
            if loading {
                VStack(spacing: 12) {
                    ProgressView().tint(.white)
                    Text("Connecting...").foregroundStyle(.white)
                    Text(url.host ?? "").font(.footnote).foregroundStyle(.gray)
                }
            }
            if let problem {
                VStack(spacing: 14) {
                    Text("Cannot connect").font(.headline)
                    Text(problem).font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
                    Text(url.absoluteString).font(.footnote.monospaced())
                    HStack(spacing: 12) {
                        Button("Change address", action: onChangeAddress).buttonStyle(.bordered)
                        Button("Retry") { self.problem = nil; loading = true; reload += 1 }.buttonStyle(.borderedProminent)
                    }
                }
                .padding(24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color(.systemBackground))
            }
        }
        .ignoresSafeArea()
        .overlay(alignment: .bottom) {
            if let expiry, Date().timeIntervalSince1970 - expirySeen > 12 * 3600 {
                HStack(spacing: 12) {
                    Text("This app stops opening on \(expiry.formatted(.dateTime.weekday(.wide).day().month(.wide).hour().minute())). Install it again from your Mac before then. The website keeps working.")
                        .font(.footnote)
                    Button("OK") { expirySeen = Date().timeIntervalSince1970 }.buttonStyle(.borderedProminent)
                }
                .padding(12)
                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12))
                .frame(maxWidth: 480)
                .padding()
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willEnterForegroundNotification)) { _ in expiry = expiringSoon() }
        .statusBarHidden()
        .persistentSystemOverlays(.hidden)
        .onAppear { UIApplication.shared.isIdleTimerDisabled = true }   // keep the phone awake while viewing
        .onDisappear { UIApplication.shared.isIdleTimerDisabled = false }
    }
}

/// With a free Apple ID the app opens for 7 days after it was installed. The date is in the signing file inside
/// the app. Gives that date when 3 days or less are left, otherwise nothing.
private func expiringSoon() -> Date? {
    guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
          let data = try? Data(contentsOf: url),
          let start = data.range(of: Data("<?xml".utf8)),
          let end = data.range(of: Data("</plist>".utf8), in: start.lowerBound..<data.endIndex),
          let plist = try? PropertyListSerialization.propertyList(from: data.subdata(in: start.lowerBound..<end.upperBound), format: nil) as? [String: Any],
          let date = plist["ExpirationDate"] as? Date else { return nil }
    return date.timeIntervalSinceNow < 3 * 24 * 3600 ? date : nil
}

/// iOS puts a bar with arrows and a tick above the keyboard for web pages. It only wastes space here,
/// so the web view's inner text view is given a subclass that reports no such bar.
private final class NoKeyboardBar: NSObject {
    @objc var inputAccessoryView: AnyObject? { nil }
}
extension WKWebView {
    func hideKeyboardBar() {
        guard let content = scrollView.subviews.first(where: { String(describing: type(of: $0)).hasPrefix("WKContent") }),
              let base: AnyClass = object_getClass(content) else { return }
        let name = "\(NSStringFromClass(base))_NoKeyboardBar"
        var replacement: AnyClass? = NSClassFromString(name)
        if replacement == nil, let made = objc_allocateClassPair(base, name, 0),
           let method = class_getInstanceMethod(NoKeyboardBar.self, #selector(getter: NoKeyboardBar.inputAccessoryView)) {
            class_addMethod(made, #selector(getter: UIResponder.inputAccessoryView), method_getImplementation(method), method_getTypeEncoding(method))
            objc_registerClassPair(made)
            replacement = made
        }
        if let replacement { object_setClass(content, replacement) }
    }
}

struct HostPage: UIViewRepresentable {
    let url: URL
    let reload: Int
    let onResult: (String?) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onResult: onResult) }

    func makeUIView(context: Context) -> WKWebView {
        // The page asks the app for three things a web view cannot do alone: share a file, read and set the clipboard.
        let config = WKWebViewConfiguration()
        config.userContentController.add(context.coordinator, name: "rd")
        let view = WKWebView(frame: .zero, configuration: config)
        context.coordinator.webView = view
        context.coordinator.homeHost = url.host?.lowercased() ?? ""
        view.hideKeyboardBar()
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        view.isOpaque = false
        view.backgroundColor = .black
        view.scrollView.isScrollEnabled = false   // the page handles all touches itself
        view.scrollView.bounces = false
        view.scrollView.contentInsetAdjustmentBehavior = .never
        context.coordinator.loaded = reload
        view.load(URLRequest(url: url, timeoutInterval: 10))
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        if context.coordinator.loaded != reload {
            context.coordinator.loaded = reload
            view.load(URLRequest(url: url, timeoutInterval: 10))
        }
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        // The Mic button: only your own Remote Desk page may use the microphone, and only the microphone.
        // iOS itself still asks you once whether this app may use it.
        func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                     initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                     decisionHandler: @escaping (WKPermissionDecision) -> Void) {
            let host = origin.host.lowercased() // the same pages the app is willing to open: the hub and the Fast link
            decisionHandler(type == .microphone && (host == homeHost || fastHosts.contains(host)) ? .grant : .deny)
        }

        let onResult: (String?) -> Void
        var loaded = 0
        var homeHost = ""
        var fastHosts = Set<String>() // computers' own addresses that the hub page sent the app to
        weak var webView: WKWebView?

        /// Messages from the page: {action: "save", name, data(base64)}, {action: "paste"}, {action: "copy", text}.
        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let body = message.body as? [String: Any], let action = body["action"] as? String else { return }
            switch action {
            case "copy":
                if let text = body["text"] as? String { UIPasteboard.general.string = text }
            case "paste":
                let text = UIPasteboard.general.string ?? ""
                guard let data = try? JSONSerialization.data(withJSONObject: [text]),
                      let json = String(data: data, encoding: .utf8) else { return }
                webView?.evaluateJavaScript("window.onNativePaste && window.onNativePaste(\(json)[0])")
            case "save":
                guard let name = body["name"] as? String, let b64 = body["data"] as? String,
                      let data = Data(base64Encoded: b64) else { return }
                let dir = FileManager.default.temporaryDirectory.appendingPathComponent("RemoteDesk", isDirectory: true)
                try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                let safe = (name as NSString).lastPathComponent
                let url = dir.appendingPathComponent(safe.isEmpty ? "file" : safe)
                do { try data.write(to: url) } catch { return }
                share(url)
            default:
                break
            }
        }

        /// Opens the iOS share sheet for a file (Save to Files, Mail, WhatsApp...).
        private func share(_ url: URL) {
            guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first,
                  var top = scene.keyWindow?.rootViewController else { return }
            while let presented = top.presentedViewController { top = presented }
            let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
            sheet.popoverPresentationController?.sourceView = webView
            top.present(sheet, animated: true)
        }
        init(onResult: @escaping (String?) -> Void) { self.onResult = onResult }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { onResult(nil) }
        /// iOS may stop the page while the app is in the background. Without this the screen stays black.
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            onResult(error.localizedDescription)
        }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            onResult(error.localizedDescription)
        }
        // Stay on Remote Desk pages: the address the app was given (the hub), and a computer's own
        // Tailscale address (*.ts.net), but only one that the hub page itself leads to (its Fast button).
        // Other links are not opened in the app.
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let host = action.request.url?.host?.lowercased() else { return .allow }
            if host == homeHost || fastHosts.contains(host) { return .allow }
            if host.hasSuffix(".ts.net"), webView.url?.host?.lowercased() == homeHost {
                fastHosts.insert(host)
                return .allow
            }
            return .cancel
        }
    }
}
