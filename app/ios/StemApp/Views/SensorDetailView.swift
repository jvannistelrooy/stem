import Charts
import SwiftUI

struct SensorDetailView: View {
    let deviceId: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var range: ChartRange = .week
    @State private var history: SensorHistory?
    @State private var loadError: String?
    @State private var renaming = false
    @State private var newName = ""
    @State private var confirmRemove = false

    enum ChartRange: Double, CaseIterable, Identifiable {
        case day = 24, week = 168, month = 720
        var id: Double { rawValue }
        var title: String { self == .day ? "24 h" : self == .week ? "7 days" : "30 days" }
    }

    var body: some View {
        if let s = model.sensor(deviceId) {
            content(s)
        } else {
            ContentUnavailableView("Sensor removed", systemImage: "leaf")
        }
    }

    private func content(_ s: Sensor) -> some View {
        List {
            Section {
                VStack(spacing: 14) {
                    MoistureGauge(sensor: s, lineWidth: 14).frame(width: 170, height: 170)
                    Label(s.statusText, systemImage: s.status.symbol)
                        .font(.title3.weight(.semibold)).foregroundStyle(s.status.color)
                    Text(advice(s)).font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity).padding(.vertical, 8)
            }

            if s.isLearning {
                Section {
                    Label {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Calibrating itself").font(.headline)
                            Text("Water the plant once, thoroughly. Stem learns this pot from that watering; until then the percentage is an estimate.")
                                .font(.subheadline).foregroundStyle(.secondary)
                        }
                    } icon: {
                        Image(systemName: "wand.and.sparkles").foregroundStyle(.tint)
                    }
                }
            }

            Section {
                Picker("Range", selection: $range) {
                    ForEach(ChartRange.allCases) { Text($0.title).tag($0) }
                }
                .pickerStyle(.segmented)
                .listRowSeparator(.hidden)
                if let history, !history.readings.isEmpty {
                    MoistureChart(readings: history.readings, threshold: s.threshold, waterings: history.waterings)
                        .frame(height: 220)
                } else if let loadError {
                    Text(loadError).foregroundStyle(.secondary)
                } else if history != nil {
                    Text("No readings in this period yet.").foregroundStyle(.secondary)
                } else {
                    ProgressView().frame(maxWidth: .infinity, minHeight: 220)
                }
            } header: {
                Text("Soil Moisture")
            } footer: {
                Text("Measured every 30 minutes. The dashed line is \"needs water\" (\(percentText(s.threshold))).")
            }

            if let history, history.reports.contains(where: { $0.batteryPct != nil }) {
                Section("Battery") {
                    BatteryChart(reports: history.reports).frame(height: 120)
                }
            }

            Section("Sensor") {
                LabeledContent("Last report") { LastSeenText(date: s.lastSeenDate) }
                LabeledContent("Battery", value: batteryText(s))
                LabeledContent("Wi-Fi signal") { SignalLabel(sensor: s).labelStyle(.titleAndIcon) }
                LabeledContent("Calibration") {
                    switch s.calibration {
                    case .automatic: Text("Automatic")
                    case .learning: Text("Learning")
                    case .manual: Text("Manual")
                    case .notCalibrated: Text("Not calibrated").foregroundStyle(.orange)
                    }
                }
                if let e = s.lastError, e != "ok" { LabeledContent("Last error", value: e) }
                LabeledContent("Firmware", value: s.fw ?? "–")
                LabeledContent("Sensor ID", value: s.deviceId).textSelection(.enabled)
            }

            if model.developerMode {
                Section {
                    NavigationLink {
                        DebugView(deviceId: deviceId)
                    } label: {
                        Label("Debug", systemImage: "ladybug")
                    }
                } footer: {
                    Text("Raw readings, calibration and every report as the sensor sent it.")
                }
            }

            Section {
                Button("Rename") { newName = s.name; renaming = true }
                Button("Remove Sensor", role: .destructive) { confirmRemove = true }
            } footer: {
                Text("To change the threshold or Wi-Fi: plug the sensor into USB-C, tap + on the plant list and turn on \"Sensor is already on my Wi-Fi\".")
            }
        }
        .navigationTitle(s.name)
        .navigationBarTitleDisplayMode(.inline)
        .refreshable {
            await model.refresh()
            await load()
        }
        .task(id: range) { await load() }
        .task {
            guard AppModel.isTour else { return }
            await AppModel.pause(2.5)
            withAnimation { range = .day }
            await AppModel.pause(2.2)
            withAnimation { range = .month }
            await AppModel.pause(2.2)
            withAnimation { range = .week }
        }
        .alert("Rename", isPresented: $renaming) {
            TextField("Name", text: $newName)
            Button("Save") { Task { await model.rename(deviceId, to: newName) } }
            Button("Cancel", role: .cancel) {}
        }
        .confirmationDialog("Remove \(s.name)?", isPresented: $confirmRemove, titleVisibility: .visible) {
            Button("Remove and delete history", role: .destructive) {
                Task { await model.remove(deviceId); dismiss() }
            }
        } message: {
            Text("The sensor keeps reporting until you set it up again or reset it; it will then reappear.")
        }
    }

    private func load() async {
        guard let backend = model.backend else { return }
        do {
            history = try await backend.history(deviceId: deviceId, hours: range.rawValue)
            loadError = nil
        } catch {
            loadError = error.localizedDescription
        }
    }

    private func batteryText(_ s: Sensor) -> String {
        var parts: [String] = [percentText(s.batteryPct)]
        if let v = s.batteryV { parts.append(String(format: "%.2f V", v)) }
        if s.charging { parts.append("charging") }
        return parts.joined(separator: " · ")
    }

    private func advice(_ s: Sensor) -> String {
        switch s.status {
        case .needsWater: return "Below \(percentText(s.threshold)). Time to water."
        case .notInSoil: return "The prongs seem to be out of the soil. Push them fully into the pot."
        case .wet: return "Soil is very wet. Make sure the pot drains."
        case .ok: return "Moisture is fine."
        case .offline: return "No report for a while. Is the battery empty, or is Wi-Fi out of reach? Plug in USB-C to force a report."
        case .invalid: return "The last reading was out of range. Push the prongs fully into the soil, or recalibrate."
        case .unknown: return "Waiting for the first reading."
        }
    }
}

struct MoistureChart: View {
    var readings: [Reading]
    var threshold: Int
    var waterings: [Reading]

    var body: some View {
        Chart {
            ForEach(readings) { r in
                AreaMark(x: .value("Time", r.date), y: .value("Moisture", r.moisturePct))
                    .interpolationMethod(.monotone)
                    .foregroundStyle(LinearGradient(colors: [.green.opacity(0.25), .green.opacity(0.02)],
                                                    startPoint: .top, endPoint: .bottom))
                LineMark(x: .value("Time", r.date), y: .value("Moisture", r.moisturePct))
                    .interpolationMethod(.monotone)
                    .foregroundStyle(.green)
            }
            RuleMark(y: .value("Needs water", threshold))
                .lineStyle(StrokeStyle(lineWidth: 1, dash: [4, 4]))
                .foregroundStyle(.orange)
            ForEach(waterings) { w in
                PointMark(x: .value("Time", w.date), y: .value("Moisture", w.moisturePct))
                    .symbol { Image(systemName: "drop.fill").font(.caption2).foregroundStyle(.blue) }
            }
        }
        .chartYScale(domain: 0...100)
        .chartYAxis { AxisMarks(values: [0, 25, 50, 75, 100]) { v in
            AxisGridLine()
            AxisValueLabel { if let i = v.as(Int.self) { Text(percentText(i)) } }
        } }
    }
}

struct BatteryChart: View {
    var reports: [ReportPoint]

    var body: some View {
        Chart(reports.filter { $0.batteryPct != nil }) { r in
            LineMark(x: .value("Time", r.date), y: .value("Battery", r.batteryPct ?? 0))
                .foregroundStyle(.gray)
        }
        .chartYScale(domain: 0...100)
    }
}
