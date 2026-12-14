// Sound helper for Remote Desk: writes what the Mac is playing to standard output,
// as 48 kHz stereo 32-bit float samples. Needs the Screen Recording permission, like the picture does.
import Foundation
import ScreenCaptureKit
import CoreMedia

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
