// Sound helper for Remote Desk: writes what the Mac is playing to standard output,
// as 48 kHz stereo 32-bit float samples. Needs the Screen Recording permission, like the picture does.
import Foundation
import ScreenCaptureKit
import CoreMedia

// With arguments it instead reads or changes the Mac's sound input (the microphone apps listen to):
//   audio input            prints "<uid>\t<name>" of the current input
//   audio input-name NAME  switches to the first input whose name contains NAME
//   audio input-uid UID    switches to the input with that uid
import CoreAudio

func soundProp<T>(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector, _ value: inout T) -> Bool {
    var addr = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var size = UInt32(MemoryLayout<T>.size)
    return AudioObjectGetPropertyData(id, &addr, 0, nil, &size, &value) == noErr
}
func soundText(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String {
    var text: Unmanaged<CFString>?
    guard soundProp(id, selector, &text), let t = text else { return "" }
    return t.takeRetainedValue() as String
}
func soundDevices() -> [AudioDeviceID] {
    let system = AudioObjectID(kAudioObjectSystemObject)
    var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(system, &addr, 0, nil, &size) == noErr else { return [] }
    var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
    guard AudioObjectGetPropertyData(system, &addr, 0, nil, &size, &ids) == noErr else { return [] }
    return ids
}
func hasInput(_ id: AudioDeviceID) -> Bool {
    var addr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams, mScope: kAudioDevicePropertyScopeInput, mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    return AudioObjectGetPropertyDataSize(id, &addr, 0, nil, &size) == noErr && size > 0
}
func setInput(_ id: AudioDeviceID) -> Bool {
    var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var dev = id
    return AudioObjectSetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, UInt32(MemoryLayout<AudioDeviceID>.size), &dev) == noErr
}
let args = CommandLine.arguments
if args.count > 1 {
    switch args[1] {
    case "input":
        var cur = AudioDeviceID(0)
        guard soundProp(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultInputDevice, &cur) else { exit(1) }
        print(soundText(cur, kAudioDevicePropertyDeviceUID) + "\t" + soundText(cur, kAudioObjectPropertyName))
        exit(0)
    case "input-name", "input-uid":
        guard args.count > 2 else { exit(2) }
        let byName = args[1] == "input-name"
        let want = args[2].lowercased()
        for id in soundDevices() where hasInput(id) {
            let hit = byName ? soundText(id, kAudioObjectPropertyName).lowercased().contains(want)
                             : soundText(id, kAudioDevicePropertyDeviceUID).lowercased() == want
            if hit { exit(setInput(id) ? 0 : 1) }
        }
        exit(3) // no such input
    default:
        exit(2)
    }
}

setvbuf(stdout, nil, _IONBF, 0)
signal(SIGPIPE, SIG_DFL) // the host closed the pipe: stop

final class Tap: NSObject, SCStreamOutput, SCStreamDelegate {
    var mix = [Float32]()

    func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, sb.isValid else { return }
        try? sb.withAudioBufferList { list, _ in
            guard let first = list.first, let firstData = first.mData else { return }
            if list.count == 1 { // one buffer: mono, or stereo already mixed together
                let n = Int(first.mDataByteSize) / 4
                let src = firstData.assumingMemoryBound(to: Float32.self)
                if first.mNumberChannels >= 2 { fwrite(src, 4, n, stdout); return }
                if mix.count < n * 2 { mix = [Float32](repeating: 0, count: n * 2) }
                for i in 0..<n { mix[2 * i] = src[i]; mix[2 * i + 1] = src[i] }
                mix.withUnsafeBufferPointer { _ = fwrite($0.baseAddress, 4, n * 2, stdout) }
                return
            }
            guard let rightData = list[1].mData else { return } // left and right arrive apart: weave them
            let n = Int(min(first.mDataByteSize, list[1].mDataByteSize)) / 4
            let l = firstData.assumingMemoryBound(to: Float32.self)
            let r = rightData.assumingMemoryBound(to: Float32.self)
            if mix.count < n * 2 { mix = [Float32](repeating: 0, count: n * 2) }
            for i in 0..<n { mix[2 * i] = l[i]; mix[2 * i + 1] = r[i] }
            mix.withUnsafeBufferPointer { _ = fwrite($0.baseAddress, 4, n * 2, stdout) }
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        FileHandle.standardError.write("Sound capture stopped: \(error.localizedDescription)\n".data(using: .utf8)!)
        exit(1)
    }
}

let tap = Tap()
var running: SCStream?
Task {
    do {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        guard let display = content.displays.first else { throw NSError(domain: "RemoteDesk", code: 1, userInfo: [NSLocalizedDescriptionKey: "No display found."]) }
        let cfg = SCStreamConfiguration()
        cfg.capturesAudio = true
        cfg.sampleRate = 48000
        cfg.channelCount = 2
        cfg.excludesCurrentProcessAudio = true
        cfg.width = 2 // the picture is not used; keep it as small and slow as allowed
        cfg.height = 2
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: 1)
        let stream = SCStream(filter: SCContentFilter(display: display, excludingWindows: []), configuration: cfg, delegate: tap)
        let queue = DispatchQueue(label: "remote-desk.sound")
        try stream.addStreamOutput(tap, type: .audio, sampleHandlerQueue: queue)
        try stream.addStreamOutput(tap, type: .screen, sampleHandlerQueue: queue) // unused, but avoids a warning per frame
        try await stream.startCapture()
        running = stream
    } catch {
        FileHandle.standardError.write("Sound capture could not start: \(error.localizedDescription)\n".data(using: .utf8)!)
        exit(1)
    }
}
dispatchMain()
