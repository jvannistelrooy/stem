import SwiftUI
import UserNotifications

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var notifStatus: UNAuthorizationStatus = .notDetermined
    @State private var confirmSignOut = false

    var body: some View {
        @Bindable var model = model
        NavigationStack {
            Form {
                Section("Server") {
                    if model.isDemo {
                        LabeledContent("Mode", value: "Demo")
                    } else {
                        LabeledContent("Server", value: model.serverHost ?? "–")
                        LabeledContent("Push from server", value: model.pushConfigured ? "Configured" : "Not configured")
                    }
                    Button(model.isDemo ? "Leave Demo" : "Disconnect", role: .destructive) { confirmSignOut = true }
                }
                Section {
                    Toggle(isOn: $model.developerMode) {
                        Label("Developer Mode", systemImage: "ladybug")
                    }
                } header: {
                    Text("Prototype Testing")
                } footer: {
                    Text("Adds a Debug screen to every plant: raw readings, calibration, and each report exactly as the sensor sent it, with CSV export.")
                }
                Section {
                    switch notifStatus {
                    case .authorized, .provisional, .ephemeral:
                        Label("Notifications on", systemImage: "bell.badge")
                    case .denied:
                        Button("Turn On in Settings") {
                            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                        }
                    default:
                        Button("Allow Notifications") {
                            AppDelegate.requestPushPermission()
                            Task { try? await Task.sleep(for: .seconds(1)); await check() }
                        }
                    }
                } header: {
                    Text("Notifications")
                } footer: {
                    Text("You get a notification when a plant needs water, when a battery runs low, and when a sensor stops reporting.")
                }
                Section("About") {
                    LabeledContent("App", value: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.0")
                    Text("Stem sensors report to your server; they can't be reached directly because they sleep between measurements. Readings arrive every 2 hours, sooner when moisture changes or a plant needs water. Plug a sensor into USB-C for an immediate reading.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .task { await check() }
            .confirmationDialog("Disconnect from this server?", isPresented: $confirmSignOut, titleVisibility: .visible) {
                Button("Disconnect", role: .destructive) { model.signOut(); dismiss() }
            } message: {
                Text("Your sensors and their history stay on the server. You can pair again with the QR code.")
            }
        }
    }

    private func check() async {
        notifStatus = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    }
}
