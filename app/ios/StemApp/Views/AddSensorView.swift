import SwiftUI

/// Guided setup of a sensor through its own WPA2 setup hotspot:
/// name + plant type -> join "Stem-XXXXXX" -> write relay URL + token -> calibrate -> home Wi-Fi -> wait for first report.
struct AddSensorView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    enum Step: Equatable { case intro, calibrate, wifi, waiting, done(Sensor), timeout }

    @State private var step: Step = AppModel.screenshotScreen == "calibrate" ? .calibrate : .intro
    @State private var name = ""
    @State private var plant: PlantType = .typical
    @State private var setupPassword = ""
    @State private var busy = false
    @State private var error: String?

    @State private var token: DeviceToken?
    @State private var cal: PortalParser.CalPage? = AppModel.screenshotScreen == "calibrate"
        ? .init(pct: 97, rawMv: 905, message: "✔ wet point saved: 905 mV", calibrated: true) : nil
    @State private var dryDone = AppModel.screenshotScreen == "calibrate"
    @State private var wetDone = AppModel.screenshotScreen == "calibrate"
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
                case .calibrate: calibrate
                case .wifi: wifi
                case .waiting: waiting
                case let .done(s): done(s)
                case .timeout: timeout
                }
                if let error {
                    Section { Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.red) }
                }
            }
            .navigationTitle("Add sensor")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(isDone ? "Done" : "Cancel") { Hotspot.leave(); dismiss() }
                }
            }
            .interactiveDismissDisabled(busy)
            .task { if AppModel.isTour && model.isDemo { await tour() } }
            .disabled(busy)
            .overlay { if busy { ProgressView().controlSize(.large) } }
        }
    }

    private var isDone: Bool { if case .done = step { return true } else { return false } }

    // MARK: steps

    @ViewBuilder private var intro: some View {
        Section {
            Step1Row(n: 1, text: "Plug a USB-C cable into the sensor. The light blinks slowly: setup mode is open for 5 minutes.")
            Step1Row(n: 2, text: "Type the setup password from the sensor's label below.")
            Step1Row(n: 3, text: "Your iPhone joins the sensor's own Wi-Fi for a moment, then returns to your home Wi-Fi.")
        } header: { Text("Before you start") }
        Section("Plant") {
            TextField("Name, e.g. Monstera living room", text: $name)
            Picker("Type", selection: $plant) {
                ForEach(PlantType.allCases) { Text($0.title).tag($0) }
            }
            LabeledContent("Needs water below", value: "\(plant.threshold) %")
        }
        Section {
            SecureField("Setup password (12 characters, on the label)", text: $setupPassword)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
            Toggle("Sensor is already on my Wi-Fi", isOn: $keepWiFi)
            Button("Connect to sensor") { run(connect) }
                .disabled(setupPassword.count < 8)
        } footer: {
            Text("No label? Plug the sensor into a computer and type config in the USB console: it shows setup_pass.")
        }
    }

    @ViewBuilder private var calibrate: some View {
        Section {
            VStack(spacing: 6) {
                Text(cal.map { "\($0.pct) %" } ?? "–").font(.system(size: 48, weight: .semibold, design: .rounded))
                Text(cal.map { "raw \($0.rawMv) mV" } ?? "").font(.caption).foregroundStyle(.secondary)
                if let m = cal?.message { Text(m).font(.footnote).foregroundStyle(cal?.ok == false ? Color.red : Color.green) }
            }
            .frame(maxWidth: .infinity)
            Button("Measure again") { run { cal = try await portal.calibrate(.measure) } }
        } header: { Text("Calibrate (recommended, once)") }
        Section {
            Button {
                run { cal = try await portal.calibrate(.dry); dryDone = cal?.ok ?? false }
            } label: { Label("1. Save DRY: prongs fully in dry potting mix (or in free air, hands away)", systemImage: dryDone ? "checkmark.circle.fill" : "circle") }
            Button {
                run { cal = try await portal.calibrate(.wet); wetDone = cal?.ok ?? false }
            } label: { Label("2. Save WET: water that pot until it drains, wait 10 min, same depth", systemImage: wetDone ? "checkmark.circle.fill" : "circle") }
        } footer: {
            Text("Assemble the sensor fully first. Calibrate in potting mix, not in a glass of water: the prongs measure the soil itself, so water would set 100 % wrongly. Afterwards dry mix reads about 0 % and a freshly watered pot 90 to 100 %.")
        }
        Section {
            Button(dryDone && wetDone ? "Next" : "Skip for now") { run(toWiFi) }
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
            Button("Connect sensor to Wi-Fi") { run(joinWiFi) }.disabled(ssid.isEmpty)
        } header: { Text("Your home Wi-Fi") } footer: {
            Text("2.4 GHz networks only. The sensor joins, closes its setup Wi-Fi and sends its first reading.")
        }
    }

    @ViewBuilder private var waiting: some View {
        Section {
            HStack(spacing: 12) {
                ProgressView()
                Text("Waiting for the first reading… This takes up to a minute.")
            }
        }
    }

    @ViewBuilder private func done(_ s: Sensor) -> some View {
        Section {
            PlantCard(sensor: s).listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
        } header: { Text("All set") } footer: {
            Text("Unplug the USB cable and push the prongs fully into the soil. You'll get a notification when it needs water.")
        }
    }

    @ViewBuilder private var timeout: some View {
        Section {
            Text("The sensor didn't report yet. Common causes: wrong Wi-Fi password, a 5 GHz-only network, or the server address isn't reachable from your Wi-Fi.")
            Text("Unplug and re-plug USB-C, then try again. The LED blinks fast for 1.5 s when a report fails.")
                .foregroundStyle(.secondary)
            Button("Try again") { step = .intro; error = nil }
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
            cal = .init(pct: 4, rawMv: 1870, message: nil, calibrated: false)
            step = .calibrate
            return
        }
        let tok = try await backend.newDeviceToken(label: name.isEmpty ? nil : name)
        token = tok
        try await Hotspot.join(password: setupPassword)
        var changes = ["url": tok.ingestUrl, "token": tok.token, "dry": String(plant.threshold)]
        if !name.trimmingCharacters(in: .whitespaces).isEmpty { changes["name"] = name.utf8Prefix(maxBytes: 64) } // firmware 1.5.3 limit: 64 bytes of UTF-8
        try await portal.updateSettings(changes)
        cal = try? await portal.calibrate(.measure)
        dryDone = cal?.calibrated ?? false
        wetDone = cal?.calibrated ?? false
        step = .calibrate
    }

    private func toWiFi() async throws {
        if keepWiFi {
            if !model.isDemo { await portal.exit() }
            Hotspot.leave()
            await waitForReport()
            return
        }
        if !model.isDemo { networks = (try? await portal.scanNetworks()) ?? [] } else { networks = ["Home", "Home-Guest"] }
        if ssid.isEmpty { ssid = networks.first ?? "" }
        step = .wifi
    }

    private func joinWiFi() async throws {
        if !model.isDemo {
            try await portal.joinWiFi(ssid: ssid, password: wifiPassword)
            Hotspot.leave()
        }
        await waitForReport()
    }

    private func waitForReport() async {
        step = .waiting
        guard let backend = model.backend else { return }
        if model.isDemo {
            try? await Task.sleep(for: .seconds(2))
            if var s = try? await backend.sensors().sensors.first {
                s.name = name.isEmpty ? "New plant" : name
                step = .done(s)
            }
            return
        }
        guard let token else { return }
        let deadline = Date.now.addingTimeInterval(150)
        while Date.now < deadline {
            try? await Task.sleep(for: .seconds(4))
            if let st = try? await backend.tokenStatus(token.token), let s = st.sensor {
                model.upsert(s)
                step = .done(s)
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
        cal = .init(pct: 4, rawMv: 1870, message: nil, calibrated: false)
        withAnimation { step = .calibrate }
        await AppModel.pause(2.5)
        busy = true; await AppModel.pause(0.8); busy = false
        withAnimation { cal = .init(pct: 0, rawMv: 1502, message: "✔ dry point saved: 1502 mV", calibrated: false); dryDone = true }
        await AppModel.pause(2.5)
        busy = true; await AppModel.pause(0.8); busy = false
        withAnimation { cal = .init(pct: 97, rawMv: 905, message: "✔ wet point saved: 905 mV", calibrated: true); wetDone = true }
        await AppModel.pause(2.5)
        networks = ["Home", "Home-Guest", "Ziggo-2.4"]
        ssid = "Home"
        withAnimation { step = .wifi }
        await AppModel.pause(1.2)
        await type("garden-of-eden") { wifiPassword = $0 }
        await AppModel.pause(1)
        withAnimation { step = .waiting }
        await AppModel.pause(3)
        if var s = try? await DemoBackend().sensors().sensors.first {
            s.name = name
            withAnimation { step = .done(s) }
        }
        await AppModel.pause(4.5)
        dismiss()
    }
}

private struct Step1Row: View {
    var n: Int
    var text: String
    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Text("\(n)").font(.callout.bold()).frame(width: 24, height: 24)
                .background(Circle().fill(Color.green.opacity(0.2)))
            Text(text)
        }
    }
}
