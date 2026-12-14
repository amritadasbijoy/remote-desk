import SwiftUI

/// First screen: asks for the address of the computer running the Remote Desk host.
struct SetupView: View {
    @State var address: String
    let onConnect: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Remote Desk").font(.title2.bold())
            Text("Address").font(.subheadline).foregroundStyle(.secondary)
            TextField("https://desk.techistbd.com", text: $address)
                .keyboardType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .padding(12)
                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
                .onSubmit(connect)
            Button(action: connect) {
                Text("Connect").bold().frame(maxWidth: .infinity).padding(.vertical, 6)
            }
            .buttonStyle(.borderedProminent)
            .disabled(hostURL(address) == nil)
            Text("Leave it as desk.techistbd.com to see all your computers. Or type one computer's own address, like 100.1.2.3:8790 (needs Tailscale).")
                .font(.footnote).foregroundStyle(.secondary)
        }
        .padding(24)
        .frame(maxWidth: 420)
    }

    private func connect() {
        if hostURL(address) != nil { onConnect(address.trimmingCharacters(in: .whitespacesAndNewlines)) }
    }
}
