import Charts
import SwiftUI

/// Prototype testing: everything the sensor reports, unprocessed. Reached from a plant page when
/// Settings > Developer mode is on.
struct DebugView: View {
    let deviceId: String
    @Environment(AppModel.self) private var model
    @State private var debug: SensorDebug?
    @State private var history: SensorHistory?
    @State private var error: String?
    @State private var copied = false

    var body: some View {
        List {
            if let error {
                Section { Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.red) }
            }
            if let s = model.sensor(deviceId) {
                Section {
                    row("Raw reading", s.rawMv.map { "\($0) mV" })
                    row("Moisture", percentText(s.moisturePct))
                    row("In soil", s.inSoil.map { $0 ? "yes" : "no (prongs in air?)" })
                    row("Reading valid", s.readingValid.map { $0 ? "yes" : "NO" })
                } header: { Text("Measurement") }

                Section {
                    row("Mode", s.calMode ?? "firmware before 1.6.0")
                    row("Dry point (0%)", s.calDryMv.map { "\($0) mV" })
                    row("Wet point (100%)", s.calWetMv.map { "\($0) mV" })
                    row("Wet point learned", s.calLearned.map { $0 ? "yes" : "no, still the estimate (water once)" })
                } header: { Text("Calibration") } footer: {
                    Text("Automatic calibration learns wet from the lowest steady reading after a watering and dry from the highest steady in-soil reading. To reset it for a new pot, set the sensor up again from the + button.")
                }
            }

            if let h = history, h.readings.contains(where: { $0.rawMv != nil }), let s = model.sensor(deviceId) {
                Section("Raw Readings, 7 Days") {
                    RawChart(readings: h.readings, dry: s.calDryMv, wet: s.calWetMv).frame(height: 200)
                }
            }

            if let d = debug {
                Section {
                    ForEach(d.lastPayload.keys.sorted(), id: \.self) { k in
                        row(k, d.lastPayload[k]?.description).font(.system(.footnote, design: .monospaced))
                    }
                    Button(copied ? "Copied" : "Copy JSON") {
                        UIPasteboard.general.string = prettyJSON(d.lastPayload)
                        copied = true
                    }
                    ShareLink(item: csv(d), preview: SharePreview("Stem \(deviceId) reports.csv")) {
                        Label("Export Reports as CSV", systemImage: "square.and.arrow.up")
                    }
                } header: { Text("Last Report, as Sent") }

                Section("Report Log") {
                    ForEach(d.reports) { r in
                        VStack(alignment: .leading, spacing: 3) {
                            HStack {
                                Text(r.date, format: .dateTime.day().month().hour().minute())
                                    .font(.subheadline.weight(.medium))
                                Spacer()
                                Text(r.payload["trigger"]?.description ?? "–")
                                    .font(.caption.weight(.semibold))
                                    .padding(.horizontal, 6).padding(.vertical, 2)
                                    .background(Capsule().fill(Color.secondary.opacity(0.15)))
                            }
                            Text(summary(r.payload))
                                .font(.system(.caption, design: .monospaced)).foregroundStyle(.secondary)
                        }
                    }
                }
            } else if error == nil {
                Section { ProgressView().frame(maxWidth: .infinity) }
            }
        }
        .navigationTitle("Debug")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await load() }
        .task { await load() }
    }

    private func row(_ title: String, _ value: String?) -> some View {
        LabeledContent(title, value: value ?? "–")
    }

    private func summary(_ p: [String: JSONValue]) -> String {
        func v(_ k: String) -> String { p[k]?.description ?? "–" }
        return "\(v("raw_mv")) mV · \(v("moisture_pct"))% · \(v("battery_v")) V · \(v("rssi")) dBm · wake \(v("wake")) · #\(v("seq")) · \(v("last_error"))"
    }

    private func csv(_ d: SensorDebug) -> String {
        let keys = Array(Set(d.reports.flatMap { $0.payload.keys }).subtracting(["history"])).sorted()
        var lines = [(["received_utc"] + keys).joined(separator: ",")]
        let iso = ISO8601DateFormatter()
        for r in d.reports.reversed() {
            let cells = keys.map { k -> String in
                let s = r.payload[k]?.description ?? ""
                return s.contains(",") || s.contains("\"") ? "\"" + s.replacingOccurrences(of: "\"", with: "\"\"") + "\"" : s
            }
            lines.append(([iso.string(from: r.date)] + cells).joined(separator: ","))
        }
        return lines.joined(separator: "\n")
    }

    private func load() async {
        guard let backend = model.backend else { return }
        do {
            async let d = backend.debug(deviceId: deviceId)
            async let h = backend.history(deviceId: deviceId, hours: 168)
            let (dd, hh) = try await (d, h)
            debug = dd
            history = hh
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// Raw detector voltage over time, with the calibration points in use. Low mV = wet.
struct RawChart: View {
    var readings: [Reading]
    var dry: Int?
    var wet: Int?

    var body: some View {
        Chart {
            ForEach(readings.filter { $0.rawMv != nil }) { r in
                LineMark(x: .value("Time", r.date), y: .value("mV", r.rawMv ?? 0))
                    .foregroundStyle(.purple)
            }
            if let dry {
                RuleMark(y: .value("Dry", dry))
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [4, 4])).foregroundStyle(.orange)
                    .annotation(position: .top, alignment: .leading) { Text(verbatim: "dry \(dry) mV").font(.caption2).foregroundStyle(.orange) }
            }
            if let wet {
                RuleMark(y: .value("Wet", wet))
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [4, 4])).foregroundStyle(.blue)
                    .annotation(position: .bottom, alignment: .leading) { Text(verbatim: "wet \(wet) mV").font(.caption2).foregroundStyle(.blue) }
            }
        }
        .chartYAxis {
            AxisMarks { v in
                AxisGridLine()
                AxisValueLabel { if let i = v.as(Int.self) { Text(verbatim: "\(i)") } }
            }
        }
        .chartYAxisLabel("mV")
    }
}
