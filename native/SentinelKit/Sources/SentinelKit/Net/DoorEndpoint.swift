import Foundation

/// Where the app's door is (PLAN § 13, SECURITY.md S1). No setting, defaults key, variable, file or link can
/// change it in any build.
public enum DoorEndpoint {
    #if !DEBUG
    /// The one address a Release build can reach. It is not compiled into Debug builds at all.
    static let hub = URL(string: "https://hub.example.ts.net:8443")!
    #endif

    /// Release: the hub. Debug: the loopback override, or nil, so a Debug build given no door sends nothing.
    public static func resolve(launchArguments: [String]) -> URL? {
        #if DEBUG
        return loopbackOverride(launchArguments)
        #else
        return hub
        #endif
    }

    /// The door's name in signed messages and the address guard's host: read from the resolved endpoint, never a
    /// second constant.
    public static func doorName(of endpoint: URL) -> String? {
        guard let host = endpoint.host, let port = endpoint.port else { return nil }
        return "\(host):\(port)"
    }

    #if DEBUG
    /// `-SentinelDoor http://127.0.0.1:48NN`, nothing else.
    static func loopbackOverride(_ arguments: [String]) -> URL? {
        guard let i = arguments.firstIndex(of: "-SentinelDoor"), i + 1 < arguments.count,
              let url = URL(string: arguments[i + 1]), url.scheme == "http", url.host == "127.0.0.1",
              let port = url.port, (4800...4899).contains(port), url.path.isEmpty || url.path == "/",
              url.query == nil, url.fragment == nil, url.user == nil, url.password == nil else { return nil }
        return url
    }
    #endif
}
