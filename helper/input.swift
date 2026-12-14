// Input helper: reads one command per line on stdin and posts mouse/keyboard events.
// Needs Accessibility permission (System Settings > Privacy & Security > Accessibility).
import Foundation
import CoreGraphics
import ApplicationServices

setvbuf(stdout, nil, _IOLBF, 0)

let src = CGEventSource(stateID: .hidSystemState)
var leftDown = false
var rightDown = false

func displays() -> [CGDirectDisplayID] {
    var count: UInt32 = 0
    CGGetActiveDisplayList(0, nil, &count)
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    CGGetActiveDisplayList(count, &ids, &count)
    return Array(ids.prefix(Int(count)))
}

// Screen index + position 0..1 inside that screen -> global point.
func point(_ screen: Int, _ nx: Double, _ ny: Double) -> CGPoint {
    let ids = displays()
    let id = (screen >= 0 && screen < ids.count) ? ids[screen] : CGMainDisplayID()
    let b = CGDisplayBounds(id)
    let x = b.origin.x + min(max(nx, 0), 1) * (b.width - 1)
    let y = b.origin.y + min(max(ny, 0), 1) * (b.height - 1)
    return CGPoint(x: x, y: y)
}

func mouse(_ type: CGEventType, _ p: CGPoint, _ button: CGMouseButton, _ clicks: Int64 = 1) {
    guard let e = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: p, mouseButton: button) else { return }
    e.setIntegerValueField(.mouseEventClickState, value: clicks)
    e.post(tap: .cghidEventTap)
}

func flags(_ bits: Int) -> CGEventFlags {
    var f = CGEventFlags()
    if bits & 1 != 0 { f.insert(.maskShift) }
    if bits & 2 != 0 { f.insert(.maskControl) }
    if bits & 4 != 0 { f.insert(.maskAlternate) }
    if bits & 8 != 0 { f.insert(.maskCommand) }
    return f
}

func typeText(_ text: String) {
    for ch in text {
        let units = Array(String(ch).utf16)
        for down in [true, false] {
            guard let e = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: down) else { continue }
            e.flags = []
            e.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
            e.post(tap: .cghidEventTap)
        }
        usleep(2000)
    }
}

var heldKeys = Set<UInt16>()
func releaseAll(_ p: CGPoint) {
    if leftDown { mouse(.leftMouseUp, p, .left); leftDown = false }
    if rightDown { mouse(.rightMouseUp, p, .right); rightDown = false }
    // Also let go of any key still held (for example Cmd after the viewer lost focus).
    for code in heldKeys { CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false)?.post(tap: .cghidEventTap) }
    heldKeys.removeAll()
}

// Report status so the server can tell the user what is missing.
func report(prompt: Bool) {
    let opts = ["AXTrustedCheckOptionPrompt": prompt] as CFDictionary
    let trusted = AXIsProcessTrustedWithOptions(opts)
    let info = displays().map { id -> String in
        let b = CGDisplayBounds(id)
        return "{\"w\":\(Int(b.width)),\"h\":\(Int(b.height))}"
    }.joined(separator: ",")
    print("{\"trusted\":\(trusted),\"capture\":\(CGPreflightScreenCaptureAccess()),\"screens\":[\(info)]}")
}
report(prompt: true)

var last = CGPoint.zero

while let line = readLine() {
    let a = line.split(separator: " ").map(String.init)
    guard let cmd = a.first else { continue }
    switch cmd {
    case "move":
        guard a.count >= 4, let s = Int(a[1]), let x = Double(a[2]), let y = Double(a[3]) else { continue }
        last = point(s, x, y)
        if leftDown { mouse(.leftMouseDragged, last, .left) }
        else if rightDown { mouse(.rightMouseDragged, last, .right) }
        else { mouse(.mouseMoved, last, .left) }
    case "down", "up":
        guard a.count >= 6, let b = Int(a[1]), let s = Int(a[2]), let x = Double(a[3]), let y = Double(a[4]),
              let clicks = Int64(a[5]) else { continue }
        last = point(s, x, y)
        let isDown = cmd == "down"
        if b == 2 {
            mouse(isDown ? .rightMouseDown : .rightMouseUp, last, .right, clicks)
            rightDown = isDown
        } else {
            mouse(isDown ? .leftMouseDown : .leftMouseUp, last, .left, clicks)
            leftDown = isDown
        }
    case "scroll":
        guard a.count >= 3, let dx = Int32(a[1]), let dy = Int32(a[2]) else { continue }
        CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0)?
            .post(tap: .cghidEventTap)
    case "key":
        guard a.count >= 4, let code = UInt16(a[1]), let bits = Int(a[3]) else { continue }
        guard let e = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: a[2] == "1") else { continue }
        e.flags = flags(bits)
        e.post(tap: .cghidEventTap)
        if a[2] == "1" { heldKeys.insert(code) } else { heldKeys.remove(code) }
    case "text":
        guard a.count >= 2, let data = Data(base64Encoded: a[1]), let text = String(data: data, encoding: .utf8) else { continue }
        typeText(text)
    case "release":
        releaseAll(last)
    case "info":
        report(prompt: false)
    default:
        continue
    }
}
