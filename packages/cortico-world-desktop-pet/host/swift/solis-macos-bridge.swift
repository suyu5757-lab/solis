import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

// MARK: - Privacy Blacklist (Hard Guardrail)
private let privateAppKeywords: [String] = [
    "wechat", "微信", "1password", "keychain", "passwords",
    "bitwarden", "keepass", "signal", "telegram"
]

private func isPrivateApp(name: String?, bundleId: String?) -> Bool {
    let hay = ((name ?? "") + " " + (bundleId ?? "")).lowercased()
    for kw in privateAppKeywords {
        if hay.contains(kw) { return true }
    }
    return false
}

// MARK: - JSON Output Helper (Thread-safe NDJSON)
private let stdoutLock = NSLock()
private func emitJSON(_ obj: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(obj),
          let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
          let str = String(data: data, encoding: .utf8) else { return }
    stdoutLock.lock()
    defer { stdoutLock.unlock() }
    if let out = (str + "\n").data(using: .utf8) {
        FileHandle.standardOutput.write(out)
    }
}

// MARK: - AX Helpers
private func axCopy(_ el: AXUIElement, _ attr: String) -> CFTypeRef? {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(el, attr as CFString, &value)
    return err == .success ? value : nil
}

private func axPoint(_ el: AXUIElement) -> CGPoint? {
    guard let ref = axCopy(el, kAXPositionAttribute), CFGetTypeID(ref) == AXValueGetTypeID() else { return nil }
    var pt = CGPoint.zero
    return AXValueGetValue(ref as! AXValue, .cgPoint, &pt) ? pt : nil
}

private func axSize(_ el: AXUIElement) -> CGSize? {
    guard let ref = axCopy(el, kAXSizeAttribute), CFGetTypeID(ref) == AXValueGetTypeID() else { return nil }
    var sz = CGSize.zero
    return AXValueGetValue(ref as! AXValue, .cgSize, &sz) ? sz : nil
}

private func axString(_ el: AXUIElement, _ attr: String) -> String {
    if let s = axCopy(el, attr) as? String { return s }
    return ""
}

private func axChildren(_ el: AXUIElement) -> [AXUIElement] {
    guard let arr = axCopy(el, kAXChildrenAttribute) as? [AXUIElement] else { return [] }
    return arr
}

private func isFrontAppFullscreen(_ app: NSRunningApplication) -> Bool {
    let axApp = AXUIElementCreateApplication(app.processIdentifier)
    if let winRef = axCopy(axApp, kAXFocusedWindowAttribute), CFGetTypeID(winRef) == AXUIElementGetTypeID() {
        let win = winRef as! AXUIElement
        if let fs = axCopy(win, "AXFullScreen") as? Bool, fs {
            return true
        }
        if let pt = axPoint(win), let sz = axSize(win) {
            for scr in NSScreen.screens {
                let f = scr.frame
                if sz.width >= f.width - 4 && sz.height >= f.height - 4 &&
                    abs(pt.x - f.origin.x) <= 4 {
                    return true
                }
            }
        }
    }
    return false
}

private func readFrontAppPayload() -> [String: Any] {
    guard let app = NSWorkspace.shared.frontmostApplication else {
        return ["name": NSNull(), "private": false, "fullscreen": false]
    }
    let rawName = app.localizedName ?? ""
    let bundleId = app.bundleIdentifier ?? ""
    let priv = isPrivateApp(name: rawName, bundleId: bundleId)
    let fs = isFrontAppFullscreen(app)
    return [
        "name": priv ? NSNull() : (rawName.isEmpty ? NSNull() : rawName),
        "private": priv,
        "fullscreen": fs
    ]
}

// MARK: - Desktop Map (Dock + Dock Icons + Finder Desktop Icons)
private func readDesktopMapPayload() -> [String: Any] {
    let trusted = AXIsProcessTrusted()
    var dockObj: Any = NSNull()
    var dockIcons: [[String: Any]] = []
    var desktopIcons: [[String: Any]] = []

    let mainScreenFrame = NSScreen.main?.frame ?? CGRect(x: 0, y: 0, width: 1440, height: 900)

    if let dockApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock").first {
        let axDock = AXUIElementCreateApplication(dockApp.processIdentifier)
        let children = axChildren(axDock)
        if let list = children.first(where: { axString($0, kAXRoleAttribute) == kAXListRole as String }) {
            if let lp = axPoint(list), let ls = axSize(list), ls.width > 0, ls.height > 0 {
                let edge: String
                if ls.width >= ls.height {
                    edge = "bottom"
                } else if lp.x < mainScreenFrame.width * 0.5 {
                    edge = "left"
                } else {
                    edge = "right"
                }
                dockObj = [
                    "x": Int(round(lp.x)),
                    "y": Int(round(lp.y)),
                    "w": Int(round(ls.width)),
                    "h": Int(round(ls.height)),
                    "edge": edge
                ]
            }
            let items = axChildren(list)
            for it in items.prefix(48) {
                if let p = axPoint(it), let s = axSize(it), s.width > 8, s.height > 8 {
                    let title = axString(it, kAXTitleAttribute)
                    dockIcons.append([
                        "title": title,
                        "x": Int(round(p.x)),
                        "y": Int(round(p.y)),
                        "w": Int(round(s.width)),
                        "h": Int(round(s.height))
                    ])
                }
            }
        }
    }

    if let finderApp = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.finder").first {
        let axFinder = AXUIElementCreateApplication(finderApp.processIdentifier)
        let topChildren = axChildren(axFinder)
        var scrollAreas: [AXUIElement] = []
        for ch in topChildren {
            if axString(ch, kAXRoleAttribute) == kAXScrollAreaRole as String {
                scrollAreas.append(ch)
            }
        }
        if let area = scrollAreas.first {
            var candidates: [AXUIElement] = []
            for el in axChildren(area) {
                let role = axString(el, kAXRoleAttribute)
                if role == kAXGroupRole as String {
                    let sub = axChildren(el)
                    if sub.isEmpty {
                        candidates.append(el)
                    } else {
                        candidates.append(contentsOf: sub)
                    }
                } else {
                    candidates.append(el)
                }
            }
            for el in candidates.prefix(64) {
                if let ep = axPoint(el), let es = axSize(el),
                   es.width >= 24, es.height >= 24, es.width <= 300, es.height <= 300 {
                    var ename = axString(el, kAXTitleAttribute)
                    if ename.isEmpty { ename = axString(el, kAXDescriptionAttribute) }
                    let erole = axString(el, kAXRoleAttribute)
                    desktopIcons.append([
                        "name": ename,
                        "kind": erole,
                        "x": Int(round(ep.x)),
                        "y": Int(round(ep.y)),
                        "w": Int(round(es.width)),
                        "h": Int(round(es.height))
                    ])
                }
            }
        }
    }

    return [
        "dock": dockObj,
        "dockIcons": dockIcons,
        "desktopIcons": desktopIcons,
        "frontApp": readFrontAppPayload(),
        "trusted": trusted
    ]
}

// MARK: - Guarded Window Nudge & Mouse Tug
private let stateLock = NSLock()
private nonisolated(unsafe) var tugAbortFlag = false
private nonisolated(unsafe) var tugActive = false
private nonisolated(unsafe) var lastTugEndTime: TimeInterval = 0

private func setTugAbort(_ v: Bool) {
    stateLock.lock()
    tugAbortFlag = v
    stateLock.unlock()
}

private func isTugAborted() -> Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return tugAbortFlag
}

private func performWindowNudge(dx rawDx: Int) -> [String: Any] {
    guard AXIsProcessTrusted() else { return ["ok": false, "reason": "not-trusted"] }
    guard let app = NSWorkspace.shared.frontmostApplication else { return ["ok": false, "reason": "no-front-app"] }
    if isPrivateApp(name: app.localizedName, bundleId: app.bundleIdentifier) {
        return ["ok": false, "reason": "private"]
    }
    if isFrontAppFullscreen(app) {
        return ["ok": false, "reason": "fullscreen"]
    }
    let dx = max(-36, min(36, rawDx))
    let axApp = AXUIElementCreateApplication(app.processIdentifier)
    guard let winRef = axCopy(axApp, kAXFocusedWindowAttribute),
          CFGetTypeID(winRef) == AXUIElementGetTypeID() else {
        return ["ok": false, "reason": "no-window"]
    }
    let win = winRef as! AXUIElement
    guard let pos = axPoint(win) else { return ["ok": false, "reason": "no-position"] }
    var nextPt = CGPoint(x: pos.x + CGFloat(dx), y: pos.y)
    guard let axVal = AXValueCreate(.cgPoint, &nextPt) else { return ["ok": false, "reason": "ax-value-failed"] }
    let err = AXUIElementSetAttributeValue(win, kAXPositionAttribute as CFString, axVal)
    return ["ok": err == .success, "reason": err == .success ? "ok" : "ax-error-\(err.rawValue)"]
}

private func startMouseTug(targetX: Double, targetY: Double, durationMs: Int) {
    let now = Date().timeIntervalSince1970
    stateLock.lock()
    if tugActive {
        stateLock.unlock()
        emitJSON(["t": "tugResult", "ok": false, "reason": "busy"])
        return
    }
    if now - lastTugEndTime < 45.0 {
        stateLock.unlock()
        emitJSON(["t": "tugResult", "ok": false, "reason": "cooldown"])
        return
    }
    tugActive = true
    tugAbortFlag = false
    stateLock.unlock()

    DispatchQueue.global(qos: .userInteractive).async {
        defer {
            stateLock.lock()
            tugActive = false
            lastTugEndTime = Date().timeIntervalSince1970
            stateLock.unlock()
        }

        let maxMs = max(200, min(2200, durationMs))
        let startTime = Date().timeIntervalSince1970
        let deadline = startTime + Double(maxMs) / 1000.0
        var lastSetPos = CGEvent(source: nil)?.location ?? CGPoint(x: targetX, y: targetY)
        var reason = "completed"

        while Date().timeIntervalSince1970 < deadline {
            if isTugAborted() { reason = "aborted"; break }

            // Guardrail: Esc key (keyCode 53) or left mouse button held -> 0ms abort
            if CGEventSource.keyState(.combinedSessionState, key: 53) {
                reason = "esc-abort"; break
            }
            if CGEventSource.buttonState(.combinedSessionState, button: .left) {
                reason = "mouse-down-abort"; break
            }

            // Guardrail: private or fullscreen app -> 0ms abort
            if let app = NSWorkspace.shared.frontmostApplication {
                if isPrivateApp(name: app.localizedName, bundleId: app.bundleIdentifier) || isFrontAppFullscreen(app) {
                    reason = "private-or-fullscreen"; break
                }
            }

            guard let curPos = CGEvent(source: nil)?.location else { break }
            let userDeltaX = curPos.x - lastSetPos.x
            let userDeltaY = curPos.y - lastSetPos.y
            let userJump = hypot(userDeltaX, userDeltaY)
            // Fast flick > 70px/frame -> 0ms abort
            if userJump > 70.0 {
                reason = "fast-flick-abort"; break
            }

            let toTargetX = CGFloat(targetX) - curPos.x
            let toTargetY = CGFloat(targetY) - curPos.y
            let dist = hypot(toTargetX, toTargetY)
            if dist <= 6.0 {
                reason = "arrived"; break
            }

            // User pulling strongly opposite (> 45px away from lastSetPos in opposite direction)
            if userJump > 45.0 {
                let dot = userDeltaX * toTargetX + userDeltaY * toTargetY
                if dot < 0 {
                    reason = "counter-pull-abort"; break
                }
            }

            // Gentle step <= 6px per tick at 60Hz
            let step = min(6.0, dist * 0.18)
            let nx = curPos.x + (toTargetX / dist) * step
            let ny = curPos.y + (toTargetY / dist) * step
            let nextPt = CGPoint(x: nx, y: ny)
            CGWarpMouseCursorPosition(nextPt)
            lastSetPos = nextPt
            usleep(16_666) // ~60Hz
        }

        emitJSON(["t": "tugResult", "ok": reason == "completed" || reason == "arrived", "reason": reason])
    }
}

// MARK: - Watch Daemon
private final class BridgeObserver: NSObject {
    @objc func onAppActivated(_ note: Notification) {
        let payload = readFrontAppPayload()
        emitJSON([
            "t": "frontApp",
            "name": payload["name"] ?? NSNull(),
            "private": payload["private"] ?? false,
            "fullscreen": payload["fullscreen"] ?? false
        ])
    }
}

private func runWatchMode() {
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)

    let observer = BridgeObserver()
    NSWorkspace.shared.notificationCenter.addObserver(
        observer,
        selector: #selector(BridgeObserver.onAppActivated(_:)),
        name: NSWorkspace.didActivateApplicationNotification,
        object: nil
    )

    // Emit initial frontApp immediately
    let initialFront = readFrontAppPayload()
    emitJSON([
        "t": "frontApp",
        "name": initialFront["name"] ?? NSNull(),
        "private": initialFront["private"] ?? false,
        "fullscreen": initialFront["fullscreen"] ?? false
    ])

    // Read NDJSON commands from stdin on background thread
    DispatchQueue.global(qos: .userInitiated).async {
        while let line = readLine() {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { continue }
            guard let data = trimmed.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let cmd = obj["cmd"] as? String else { continue }

            switch cmd {
            case "map":
                DispatchQueue.main.async {
                    var payload = readDesktopMapPayload()
                    payload["t"] = "map"
                    emitJSON(payload)
                }
            case "windowNudge":
                let dx = (obj["dx"] as? NSNumber)?.intValue ?? 20
                DispatchQueue.main.async {
                    var res = performWindowNudge(dx: dx)
                    res["t"] = "nudgeResult"
                    emitJSON(res)
                }
            case "mouseTug":
                let tx = (obj["targetX"] as? NSNumber)?.doubleValue ?? 600.0
                let ty = (obj["targetY"] as? NSNumber)?.doubleValue ?? 600.0
                let dur = (obj["durationMs"] as? NSNumber)?.intValue ?? 1600
                startMouseTug(targetX: tx, targetY: ty, durationMs: dur)
            case "abort":
                setTugAbort(true)
            default:
                break
            }
        }
        DispatchQueue.main.async {
            NSApplication.shared.terminate(nil)
        }
    }

    withExtendedLifetime(observer) {
        app.run()
    }
}

// MARK: - Entry Point
@main
struct CoopanionMacOSBridge {
    static func main() {
        let args = CommandLine.arguments
        if args.contains("--watch") {
            runWatchMode()
        } else {
            // Default & --map single-shot mode
            emitJSON(readDesktopMapPayload())
        }
    }
}
