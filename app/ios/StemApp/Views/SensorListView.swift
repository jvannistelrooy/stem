import SwiftUI

struct SensorListView: View {
    @Environment(AppModel.self) private var model
    @State private var showAdd = false
    @State private var showSettings = false

    private let columns = [GridItem(.adaptive(minimum: 160), spacing: 14)]

    var body: some View {
        @Bindable var model = model
        NavigationStack(path: $model.path) {
            ScrollView {
                if model.isDemo {
                    Label("Demo mode: sample plants, not real sensors", systemImage: "sparkles")
                        .font(.footnote).foregroundStyle(.secondary).padding(.top, 4)
                }
                if let e = model.error {
                    Label(e, systemImage: "exclamationmark.triangle")
                        .font(.footnote).foregroundStyle(.orange).padding(.horizontal).padding(.top, 4)
                }
                if model.sensors.isEmpty && !model.isLoading {
                    ContentUnavailableView {
                        Label("No sensors yet", systemImage: "leaf")
                    } description: {
                        Text("Add your first Stem. You'll need the sensor, a USB-C cable and the setup password on its label.")
                    } actions: {
                        Button("Add sensor") { showAdd = true }.buttonStyle(.borderedProminent)
                    }
                    .padding(.top, 60)
                } else {
                    LazyVGrid(columns: columns, spacing: 14) {
                        ForEach(model.sensors) { s in
                            NavigationLink(value: s.deviceId) { PlantCard(sensor: s) }
                                .buttonStyle(.plain)
                        }
                    }
                    .padding()
                    if let t = model.lastRefresh {
                        HStack(spacing: 4) { Text("Updated"); LastSeenText(date: t) }
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            .background(Color(.systemGroupedBackground))
            .navigationTitle("Plants")
            .navigationDestination(for: String.self) { SensorDetailView(deviceId: $0) }
            .refreshable { await model.refresh() }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { showSettings = true } label: { Image(systemName: "gearshape") }
                        .accessibilityLabel("Settings")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showAdd = true } label: { Image(systemName: "plus") }
                        .accessibilityLabel("Add sensor")
                }
            }
            .sheet(isPresented: $showAdd) { AddSensorView() }
            .sheet(isPresented: $showSettings) { SettingsView() }
            .task {
                await model.refresh()
                switch AppModel.screenshotScreen {
                case "detail": if let first = model.sensors.first { model.path = [first.deviceId] }
                case "add", "calibrate": showAdd = true
                case "settings": showSettings = true
                case "tour":
                    // Own task, started once: this .task is cancelled when a plant is opened and restarts on return.
                    if !Self.tourStarted {
                        Self.tourStarted = true
                        Task { await tour() }
                    }
                default: break
                }
            }
        }
    }
}

extension SensorListView {
    @MainActor private static var tourStarted = false

    /// Recording tour: list -> plant detail -> another plant -> add sensor (runs its own steps) -> settings.
    @MainActor func tour() async {
        await AppModel.pause(3.5)
        guard model.sensors.count > 0 else { return }
        withAnimation { model.path = [model.sensors[0].deviceId] }
        await AppModel.pause(9)
        model.path = []
        await AppModel.pause(2)
        if model.sensors.count > 2 {
            model.path = [model.sensors[2].deviceId]
            await AppModel.pause(5)
            model.path = []
            await AppModel.pause(2)
        }
        showAdd = true
        while showAdd { await AppModel.pause(0.3) }
        await AppModel.pause(2)
        showSettings = true
        await AppModel.pause(6)
        showSettings = false
    }
}

struct PlantCard: View {
    var sensor: Sensor

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top) {
                MoistureGauge(sensor: sensor, lineWidth: 7).frame(width: 64, height: 64)
                Spacer()
                Image(systemName: sensor.status.symbol).foregroundStyle(sensor.status.color).font(.title3)
            }
            Text(sensor.name).font(.headline).lineLimit(2).multilineTextAlignment(.leading)
            Text(sensor.statusText).font(.subheadline.weight(.medium)).foregroundStyle(sensor.status.color)
            HStack {
                BatteryLabel(sensor: sensor)
                Spacer()
                LastSeenText(date: sensor.lastSeenDate)
            }
            .font(.caption).foregroundStyle(.secondary).labelStyle(.titleAndIcon)
        }
        .padding()
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.background, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay {
            if sensor.status == .needsWater {
                RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(Color.orange.opacity(0.6), lineWidth: 1.5)
            }
        }
        .opacity(sensor.online ? 1 : 0.7)
        .accessibilityElement(children: .combine)
    }
}
