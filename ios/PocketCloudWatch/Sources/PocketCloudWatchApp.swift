import SwiftUI
import UserNotifications

@main
struct PocketCloudWatchApp: App {
    @StateObject private var client: PocketCloudClient
    @StateObject private var manager: WatchBridgeManager

    init() {
        let c = PocketCloudClient()
        _client = StateObject(wrappedValue: c)
        _manager = StateObject(wrappedValue: WatchBridgeManager(client: c))
    }

    var body: some Scene {
        WindowGroup {
            ContentView(manager: manager, client: client)
                .preferredColorScheme(.dark)
                .onAppear {
                    UNUserNotificationCenter.current().requestAuthorization(
                        options: [.alert, .sound, .badge]
                    ) { _, _ in }
                }
        }
    }
}
