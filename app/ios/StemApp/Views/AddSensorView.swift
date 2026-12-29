import SwiftUI

/// Guided setup of a sensor through its own WPA2 setup hotspot:
/// name + plant type -> join "Stem-XXXXXX" -> write relay URL + token -> home Wi-Fi -> wait for first report.
/// No calibration step: since firmware 1.6.0 the sensor calibrates itself from the first watering.
struct AddSensorView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    enum Step: Equatable { case intro, wifi, waiting, done(Sensor), timeout }

    @State private var step: Step = .intro
    @State private var name = ""
    @State private var plant: PlantType = .typical
    @State private var setupPassword = ""
    @State private var busy = false
    @State private var error: String?

    @State private var token: DeviceToken?
    @State private var networks: [String] = []
    @State private var ssid = ""
    @State private var wifiPassword = ""
    @State private var keepWiFi = false

    private let portal = PortalClient()

    var body: some View {
        NavigationStack {
            Form {
                switch step {
                case .intro: intro
                case .wifi: wifi
                case .waiting: waiting
                case let .done(s): done(s)
                case .timeout: timeout
                }
                if let error {
                    Section { Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.red) }
                }
            }
            .navigationTitle("Add Sensor")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if !isDone { Button("Cancel") { Hotspot.leave(); dismiss() } }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if isDone { Button("Done") { dismiss() } }
                }
            }
            .interactiveDismissDisabled(busy)
            .sensoryFeedback(.success, trigger: isDone) { _, new in new }
            .task { if AppModel.isTour && model.isDemo { await tour() } }
        }
    }

    private var isDone: Bool { if case .done = step { return true } else { return false } }

    // MARK: steps

    @ViewBuilder private var intro: some View {
        Section {
            NumberedRow(n: 1, text: "Plug a USB-C cable into the sensor. The light blinks slowly: setup mode is open for 5 minutes.")
            NumberedRow(n: 2, text: "Type the setup password from the sensor's label below.")
            NumberedRow(n: 3, text: "Your iPhone joins the sensor's own Wi-Fi for a moment, then returns to your home Wi-Fi.")
        } header: { Text("Before You Start") }
        Section("Plant") {
            TextField("Name, e.g. Monstera living room", text: $name)
            Picker("Type", selection: $plant) {
                ForEach(PlantType.allCases) { Text($0.title).tag($0) }
            }
            LabeledContent("Needs water below", value: Double(plant.threshold) / 100, format: .percent)
        }
        Section {
            SecureField("Setup password", text: $setupPassword)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
            Toggle("Sensor is already on my Wi-Fi", isOn: $keepWiFi)
            ActionButton(title: "Connect to Sensor", busy: busy) { run(connect) }
                .disabled(setupPassword.count < 8)
        } footer: {
            Text("The setup password is 12 characters, printed on the sensor's label. No label? Connect the sensor to a computer and type config in the USB console: it shows setup_pass.")
        }
    }

    @ViewBuilder private var wifi: some View {
        Section {
            if networks.isEmpty {
                TextField("Network name", text: $ssid).autocorrectionDisabled().textInputAutocapitalization(.never)
            } else {
                Picker("Network", selection: $ssid) {
                    ForEach(networks, id: \.self) { Text($0).tag($0) }
                }
            }
            SecureField("Wi-Fi password", text: $wifiPassword)
            ActionButton(title: "Connect Sensor to Wi-Fi", busy: busy) { run(joinWiFi) }
                .disabled(ssid.isEmpty)
        } header: { Text("Your Home Wi-Fi") } footer: {
            Text("2.4 GHz networks only. The sensor joins, closes its setup Wi-Fi and sends its first reading.")
        }
    }

    @ViewBuilder private var waiting: some View {
        Section {
            HStack(spacing: 12) {
                ProgressView()
                Text("Waiting for the first reading. This takes up to a minute.")
            }
        }
    }

    @ViewBuilder private func done(_ s: Sensor) -> some View {
        Section {
            PlantCard(sensor: s).listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
        } header: { Text("All Set") }
        Section {
            NumberedRow(n: 1, text: "Unplug the USB cable and push the prongs fully into the soil.")
            NumberedRow(n: 2, text: "Water the plant once, thoroughly. Stem calibrates itself from that first watering; until then readings are estimates.")
        } header: { Text("Last Steps") } footer: {
            Text("You'll get a notification when the plant needs water.")
        }
    }

    @ViewBuilder private var timeout: some View {
        Section {
            Text("The sensor didn't report yet. Common causes: wrong Wi-Fi password, a 5 GHz-only network, or the server address isn't reachable from your Wi-Fi.")
            Text("Unplug and re-plug USB-C, then try again. The light blinks fast for 1.5 seconds when a report fails.")
                .foregroundStyle(.secondary)
            Button("Try Again") { step = .intro; error = nil }
        }
    }

    // MARK: actions

    private func run(_ action: @escaping () async throws -> Void) {
        Task {
            busy = true
            error = nil
            do { try await action() } catch { self.error = error.localizedDescription }
            busy = false
        }
    }

    private func connect() async throws {
        guard let backend = model.backend else { return }
        if model.isDemo {
            try await Task.sleep(for: .seconds(1))
            try await afterSettings()
            return
        }
        let tok = try await backend.newDeviceToken(label: name.isEmpty ? nil : name)
        token = tok
        try await Hotspot.join(password: setupPassword)
        var changes = ["url": tok.ingestUrl, "token": tok.token, "dry": String(plant.threshold)]
        changes["url_ca"] = tok.certPem ?? "-"  // the relay's own certificate, or "-" = expect a public one
        if !name.trimmingCharacters(in: .whitespaces).isEmpty {
            changes["name"] = name.utf8Prefix(maxBytes: 64)  // firmware 1.5.3 limit: 64 bytes of UTF-8
        }
        try await portal.updateSettings(changes)
        // New placement (not just a settings change): forget what the sensor learned about its previous pot.
        if !keepWiFi { _ = try? await portal.calibrate(.auto) }
        try await afterSettings()
    }

    private func afterSettings() async throws {
        if keepWiFi {
            if !model.isDemo { await portal.exit() }
            Hotspot.leave()
            await waitForReport()
            return
        }
        if !model.isDemo { networks = (try? await portal.scanNetworks()) ?? [] } else { networks = ["Home", "Home-Guest"] }
        if ssid.isEmpty { ssid = networks.first ?? "" }
        withAnimation { step = .wifi }
    }

    private func joinWiFi() async throws {
        if !model.isDemo {
            try await portal.joinWiFi(ssid: ssid, password: wifiPassword)
            Hotspot.leave()
        }
        await waitForReport()
    }

    private func waitForReport() async {
        withAnimation { step = .waiting }
        guard let backend = model.backend else { return }
        if model.isDemo {
            try? await Task.sleep(for: .seconds(2))
            if var s = try? await backend.sensors().sensors.first {
                s.name = name.isEmpty ? "New plant" : name
                s.calLearned = false
                withAnimation { step = .done(s) }
            }
            return
        }
        guard let token else { return }
        let deadline = Date.now.addingTimeInterval(150)
        while Date.now < deadline {
            try? await Task.sleep(for: .seconds(4))
            if let st = try? await backend.tokenStatus(token.token), let s = st.sensor {
                model.upsert(s)
                withAnimation { step = .done(s) }
                return
            }
        }
        step = .timeout
    }
}

extension AddSensorView {
    /// Recording tour (demo mode only): fills the form and runs every setup step with sample values.
    @MainActor func tour() async {
        func type(_ text: String, into field: (String) -> Void) async {
            var s = ""
            for ch in text { s.append(ch); field(s); await AppModel.pause(0.07) }
        }
        await AppModel.pause(1.5)
        await type("Ficus, hallway") { name = $0 }
        await AppModel.pause(0.6)
        withAnimation { plant = .thirsty }
        await AppModel.pause(0.8)
        withAnimation { plant = .typical }
        await AppModel.pause(0.6)
        await type("k7Rm2xQp9aLw") { setupPassword = $0 }
        await AppModel.pause(0.8)
        busy = true
        await AppModel.pause(1.8)
        busy = false
        networks = ["Home", "Home-Guest", "Ziggo-2.4"]
        ssid = "Home"
        withAnimation { step = .wifi }
        await AppModel.pause(1.2)
        await type("garden-of-eden") { wifiPassword = $0 }
        await AppModel.pause(0.8)
        busy = true
        await AppModel.pause(1.2)
        busy = false
        withAnimation { step = .waiting }
        await AppModel.pause(3)
        if var s = try? await DemoBackend().sensors().sensors.first {
            s.name = name
            s.calLearned = false
            withAnimation { step = .done(s) }
        }
        await AppModel.pause(5)
        dismiss()
    }
}

/// A form button that shows a spinner in place while its action runs (instead of a full-screen overlay).
struct ActionButton: View {
    var title: String
    var busy: Bool
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack {
                Text(title)
                Spacer()
                if busy { ProgressView() }
            }
        }
        .disabled(busy)
    }
}

struct NumberedRow: View {
    var n: Int
    var text: String
    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Text("\(n)")
                .font(.callout.bold())
                .foregroundStyle(.tint)
                .frame(width: 24, height: 24)
                .background(Circle().fill(.tint.opacity(0.15)))
            Text(text)
        }
    }
}
