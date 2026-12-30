import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Group {
            if model.mode == .unpaired {
                PairView()
            } else {
                SensorListView()
            }
        }
        .tint(.green)
    }
}

/// First screen: connect to the relay (QR link or manual), or look around in demo mode.
struct PairView: View {
    @Environment(AppModel.self) private var model
    @State private var server = ""
    @State private var key = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    VStack(alignment: .leading, spacing: 12) {
                        Image(systemName: "leaf.circle.fill").font(.system(size: 56)).foregroundStyle(.green)
                        Text("Stem").font(.largeTitle.bold())
                        Text("Your sensors sleep most of the time and send a reading every couple of hours to your Stem server. The app reads them from there and tells you when a plant needs water.")
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 8)
                }
                Section {
                    TextField("Server, e.g. stem.example.com", text: $server)
                        .textContentType(.URL).keyboardType(.URL).autocorrectionDisabled().textInputAutocapitalization(.never)
                    SecureField("App key", text: $key)
                    Button {
                        Task { await connect() }
                    } label: {
                        HStack { Text("Connect"); if busy { Spacer(); ProgressView() } }
                    }
                    .disabled(busy || server.isEmpty || key.isEmpty)
                } header: {
                    Text("Connect to your server")
                } footer: {
                    Text("Easiest: scan the QR code that the server prints at start-up with the iPhone camera. That opens this app and fills both fields. A server on your home network without a domain name can only be paired this way.")
                }
                if let error {
                    Section { Text(error).foregroundStyle(.red) }
                }
                if let e = model.error {
                    Section { Text(e).foregroundStyle(.red) }
                }
                Section {
                    Button("Try the demo (no hardware needed)") { model.startDemo() }
                }
            }
        }
    }

    private func connect() async {
        guard let url = RelayConfig.normalize(server) else { error = "Enter an https:// address, e.g. stem.example.com. Unencrypted http:// isn't supported."; return }
        busy = true
        defer { busy = false }
        do {
            try await model.pair(RelayConfig(server: url, key: key.trimmingCharacters(in: .whitespaces)))
            AppDelegate.requestPushPermission()
        } catch {
            self.error = error.localizedDescription
        }
    }
}
