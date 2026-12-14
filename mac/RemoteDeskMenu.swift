// Remote Desk app for the Mac: a window and a menu bar icon that show the host's status and start, stop or open it.
// It controls the auto-start host installed by install-autostart.sh (LaunchAgent com.remotedesk.host).
import ServiceManagement
import SwiftUI

let agentLabel = "com.remotedesk.host"
let supportDir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/RemoteDesk")
let agentPlist = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/LaunchAgents/\(agentLabel).plist")

struct HostStatus: Decodable {
    var control = false
    var capture = false
    var hub = "off"
    var hubHost = ""
    var viewers = 0
}

@MainActor
final class HostModel: ObservableObject {
    @Published var status: HostStatus?          // nil = the host is not answering
    @Published var installed = FileManager.default.fileExists(atPath: agentPlist.path)
    @Published var openAtLogin = SMAppService.mainApp.status == .enabled
    private var timer: Timer?

    init() {
        refresh()
        timer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.refresh() }
        }
    }

    /// The host's port, read from its config file (default 8790).
    var port: Int {
        guard let data = try? Data(contentsOf: supportDir.appendingPathComponent("config.json")),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let p = obj["port"] as? Int else { return 8790 }
        return p
    }

    func refresh() {
        installed = FileManager.default.fileExists(atPath: agentPlist.path)
        var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/status")!)
        req.timeoutInterval = 2
        req.cachePolicy = .reloadIgnoringLocalCacheData
        URLSession.shared.dataTask(with: req) { data, _, _ in
            let parsed = data.flatMap { try? JSONDecoder().decode(HostStatus.self, from: $0) }
            Task { @MainActor in self.status = parsed }
        }.resume()
    }

    private func launchctl(_ args: [String]) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        p.arguments = args
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        try? p.run()
        p.waitUntilExit()
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { self.refresh() }
    }
    func start() { launchctl(["bootstrap", "gui/\(getuid())", agentPlist.path]) }
    func stop() { launchctl(["bootout", "gui/\(getuid())/\(agentLabel)"]) }
    func restart() { launchctl(["kickstart", "-k", "gui/\(getuid())/\(agentLabel)"]) }

    func setOpenAtLogin(_ on: Bool) {
        do { if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() } } catch { /* shown by the unchanged toggle */ }
        openAtLogin = SMAppService.mainApp.status == .enabled
    }

    func open(_ string: String) { if let url = URL(string: string) { NSWorkspace.shared.open(url) } }
}

struct MenuContent: View {
    @ObservedObject var model: HostModel

    var body: some View {
        if let s = model.status {
            Text("Host: running")
            if s.hub == "connected" { Text("Hub: connected to \(s.hubHost)") }
            if s.hub == "connecting" { Text("Hub: not connected, retrying") }
            Text(s.viewers == 0 ? "Nobody is viewing" : "Viewing now: \(s.viewers)")
            if !s.control { Text("⚠ Mouse and keyboard are off: allow Accessibility") }
            if !s.capture { Text("⚠ No picture: allow Screen Recording") }
            if !s.control || !s.capture {
                Button("Open Privacy Settings…") { model.open("x-apple.systempreferences:com.apple.preference.security?Privacy") }
            }
        } else {
            Text(model.installed ? "Host: stopped" : "Host: not installed (run install-autostart.sh)")
        }
        Divider()
        if let s = model.status, !s.hubHost.isEmpty {
            Button("Open My Computers") { model.open("https://\(s.hubHost)") }
        }
        Button("Open This Mac's Viewer") { model.open("http://localhost:\(model.port)") }
            .disabled(model.status == nil)
        Divider()
        if model.status == nil {
            Button("Start Host") { model.start() }.disabled(!model.installed)
        } else {
            Button("Stop Host") { model.stop() }
            Button("Restart Host") { model.restart() }
        }
        Divider()
        Toggle("Open at Login", isOn: Binding(get: { model.openAtLogin }, set: { model.setOpenAtLogin($0) }))
        Button("Quit Remote Desk") { NSApplication.shared.terminate(nil) }
    }
}

/// One line of the status window: a coloured dot and a text.
struct StatusRow: View {
    let ok: Bool?            // true = green, false = red, nil = grey
    let text: String
    var body: some View {
        HStack(spacing: 10) {
            Circle().fill(ok == nil ? Color.gray : (ok! ? Color.green : Color.red)).frame(width: 10, height: 10)
            Text(text)
            Spacer()
        }
    }
}

struct MainWindow: View {
    @ObservedObject var model: HostModel

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Remote Desk").font(.title2.bold())
            VStack(alignment: .leading, spacing: 8) {
                if let s = model.status {
                    StatusRow(ok: true, text: "Host is running on this Mac")
                    if s.hub == "connected" { StatusRow(ok: true, text: "Connected to \(s.hubHost)") }
                    if s.hub == "connecting" { StatusRow(ok: false, text: "Not connected to the hub, retrying") }
                    StatusRow(ok: s.viewers > 0 ? true : nil, text: s.viewers == 0 ? "Nobody is viewing" : "Viewing now: \(s.viewers)")
                    if !s.control { StatusRow(ok: false, text: "Mouse and keyboard are off: allow Accessibility") }
                    if !s.capture { StatusRow(ok: false, text: "No picture: allow Screen Recording") }
                    if !s.control || !s.capture {
                        Button("Open Privacy Settings…") { model.open("x-apple.systempreferences:com.apple.preference.security?Privacy") }
                    }
                } else {
                    StatusRow(ok: false, text: model.installed ? "Host is stopped" : "Host is not installed (run install-autostart.sh)")
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.gray.opacity(0.12), in: RoundedRectangle(cornerRadius: 10))

            if let s = model.status, !s.hubHost.isEmpty {
                Button { model.open("https://\(s.hubHost)") } label: { Text("Open My Computers").frame(maxWidth: .infinity) }
                    .buttonStyle(.borderedProminent).controlSize(.large)
            }
            Button { model.open("http://localhost:\(model.port)") } label: { Text("Open This Mac's Viewer").frame(maxWidth: .infinity) }
                .controlSize(.large).disabled(model.status == nil)

            HStack {
                if model.status == nil {
                    Button("Start Host") { model.start() }.disabled(!model.installed)
                } else {
                    Button("Stop Host") { model.stop() }
                    Button("Restart Host") { model.restart() }
                }
                Spacer()
            }
            Toggle("Open at Login", isOn: Binding(get: { model.openAtLogin }, set: { model.setOpenAtLogin($0) }))
            Spacer(minLength: 0)
        }
        .padding(20)
        .frame(width: 360, height: 400)
    }
}

@main
struct RemoteDeskMenuApp: App {
    @StateObject private var model = HostModel()

    var body: some Scene {
        Window("Remote Desk", id: "main") {
            MainWindow(model: model)
        }
        .windowResizability(.contentSize)

        MenuBarExtra {
            MenuContent(model: model)
        } label: {
            // Plain screen = running, screen with a slash = stopped, with a person = someone is viewing.
            Image(systemName: model.status == nil ? "rectangle.slash"
                  : (model.status!.viewers > 0 ? "rectangle.inset.filled.and.person.filled" : "desktopcomputer"))
        }
    }
}
