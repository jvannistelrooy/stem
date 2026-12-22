import SwiftUI

extension Sensor.Status {
    var color: Color {
        switch self {
        case .ok: return .green
        case .needsWater: return .orange
        case .wet: return .blue
        case .offline, .invalid, .notInSoil, .unknown: return .secondary
        }
    }

    var symbol: String {
        switch self {
        case .ok: return "leaf.fill"
        case .needsWater: return "drop.triangle.fill"
        case .wet: return "drop.fill"
        case .offline: return "wifi.slash"
        case .invalid: return "exclamationmark.triangle.fill"
        case .notInSoil: return "arrow.down.to.line"
        case .unknown: return "hourglass"
        }
    }
}

/// Circular moisture gauge (number in the middle).
struct MoistureRing: View {
    var pct: Int?
    var threshold: Int
    var status: Sensor.Status
    var lineWidth: CGFloat = 8

    var body: some View {
        ZStack {
            Circle().stroke(Color.secondary.opacity(0.15), lineWidth: lineWidth)
            Circle()
                .trim(from: 0, to: CGFloat(pct ?? 0) / 100)
                .stroke(status.color.gradient, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
                .rotationEffect(.degrees(-90))
                .animation(.easeOut(duration: 0.6), value: pct)
            HStack(alignment: .firstTextBaseline, spacing: 1) {
                Text(pct.map { "\($0)" } ?? "–")
                    .font(.system(size: lineWidth * 2.9, weight: .semibold, design: .rounded))
                    .contentTransition(.numericText())
                Text("%").font(.system(size: lineWidth * 1.5, weight: .semibold, design: .rounded))
                    .foregroundStyle(.secondary)
            }
            .minimumScaleFactor(0.6)
            .lineLimit(1)
            .padding(.horizontal, lineWidth)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Soil moisture \(pct.map { "\($0) percent" } ?? "unknown")")
    }
}

/// Moisture ring plus a tick at the "needs water" threshold, at any size.
struct MoistureGauge: View {
    var sensor: Sensor
    var lineWidth: CGFloat = 8

    var body: some View {
        GeometryReader { geo in
            let d = min(geo.size.width, geo.size.height)
            ZStack {
                MoistureRing(pct: sensor.moisturePct,
                             threshold: sensor.threshold, status: sensor.status, lineWidth: lineWidth)
                Capsule()
                    .fill(Color.primary.opacity(0.55))
                    .frame(width: 2, height: lineWidth + 4)
                    .offset(y: -(d - lineWidth) / 2)
                    .rotationEffect(.degrees(Double(sensor.threshold) * 3.6))
            }
            .frame(width: d, height: d)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .aspectRatio(1, contentMode: .fit)
    }
}

struct BatteryLabel: View {
    var sensor: Sensor
    var body: some View {
        Label {
            // Low battery: the percentage itself turns red (no separate "Battery low" line).
            Text(percentText(sensor.batteryPct))
                .foregroundStyle(sensor.lowBattery ? Color.red : Color.secondary)
                .fontWeight(sensor.lowBattery ? .semibold : nil)
        } icon: {
            Image(systemName: symbol).foregroundStyle(sensor.lowBattery ? Color.red : Color.secondary)
        }
        .accessibilityLabel("Battery \(sensor.batteryPct ?? 0) percent\(sensor.lowBattery ? ", low" : "")\(sensor.charging ? ", charging" : "")")
    }

    var symbol: String {
        if sensor.charging { return "battery.100percent.bolt" }
        switch sensor.batteryPct ?? 0 {
        case 75...: return "battery.100percent"
        case 50..<75: return "battery.75percent"
        case 25..<50: return "battery.50percent"
        case 10..<25: return "battery.25percent"
        default: return "battery.0percent"
        }
    }
}

struct SignalLabel: View {
    var sensor: Sensor
    var body: some View {
        Label {
            Text(sensor.rssi.map { "\($0) dBm" } ?? "–")
        } icon: {
            Image(systemName: "wifi", variableValue: Double(sensor.signalBars) / 3)
                .foregroundStyle(sensor.signalBars == 1 ? Color.orange : Color.secondary)
        }
    }
}

struct LastSeenText: View {
    var date: Date?
    var body: some View {
        if let date {
            TimelineView(.periodic(from: .now, by: 60)) { _ in
                Text(date, format: .relative(presentation: .named, unitsStyle: .abbreviated))
            }
        } else {
            Text("never")
        }
    }
}
