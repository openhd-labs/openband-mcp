import CoreBluetooth
import Foundation

let serviceID = CBUUID(string: "F0080001-0451-4000-B000-000000000000")
let receiveID = CBUUID(string: "F0080002-0451-4000-B000-000000000000")
let sendID = CBUUID(string: "F0080003-0451-4000-B000-000000000000")

let waveService = CBUUID(string: "F0020001-0451-4000-B000-000000000000")
let waveID = CBUUID(string: "F0020002-0451-4000-B000-000000000000")

func padded(_ bytes: [UInt8]) -> [UInt8] {
    bytes + Array(repeating: 0, count: 20 - bytes.count)
}

struct Measurement {
    let start: [UInt8]
    let stop: [UInt8]
    var wave = false
}

let measurements = [
    "live": Measurement(start: padded([0xD0, 1]), stop: [0xD0, 0]),
    "oxygen": Measurement(start: [0x80, 1, 2], stop: [0x80, 2, 2]),
    "ecg": Measurement(start: padded([0x93, 1, 1, 1]), stop: padded([0x93, 1, 2, 1]), wave: true),
    "ppg": Measurement(start: [0xEB, 3, 2, 2], stop: [0xEB, 3, 2, 1], wave: true),
    "motion": Measurement(start: [0xF1, 0x20], stop: [0xF1, 0]),
    "gsr": Measurement(start: padded([0x93, 10, 1]), stop: padded([0x93, 10, 2])),
    "body_composition": Measurement(start: padded([0x93, 4, 1]), stop: padded([0x93, 4, 2]))
]

// One process owns one short connection. Only complete transfers go to stdout.
final class Band: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate {
    enum Phase { case connecting, verifying, activity, live, history, sleep, reading, closing }
    private var phase = Phase.connecting
    private var central: CBCentralManager!
    private var device: CBPeripheral?
    private var writer: CBCharacteristic?
    private var capabilities = false
    private var reply = false
    private var firmware = ""
    private var capabilityPages = [[UInt8]]()
    private var packets = [[UInt8]]()
    private var sleepPackets = [[UInt8]]()
    private var waves = [[UInt8]]()
    private var subscribed = Set<CBUUID>()
    private var samples = [[String: Any]]()
    private var timer: DispatchWorkItem?
    private let target: UUID
    private let action: String
    private let day: UInt8

    init(target: UUID, action: String, day: UInt8) {
        self.target = target
        self.action = action
        self.day = day
    }

    func run() {
        central = CBCentralManager(delegate: self, queue: .main)
        timeout(20, "band_unreachable")
        RunLoop.main.run()
    }

    private func timeout(_ seconds: Double, _ reason: String) {
        timer?.cancel()
        let task = DispatchWorkItem { [weak self] in
            guard let self else { return }
            let partial = self.phase == .live && (!self.samples.isEmpty || !self.waves.isEmpty ||
                (self.action == "motion" && !self.packets.isEmpty))
            self.finish(partial ? nil : reason)
        }
        timer = task
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: task)
    }

    private func write(_ bytes: [UInt8]) {
        guard let device, let writer, device.state == .connected,
              device.canSendWriteWithoutResponse else {
            finish("write_unavailable")
            return
        }
        device.writeValue(Data(bytes), for: writer, type: .withoutResponse)
    }

    private func finish(_ error: String? = nil) {
        guard phase != .closing else { return }
        let measuring = phase == .live
        phase = .closing
        timer?.cancel()
        central.stopScan()
        if measuring, let measurement = measurements[action] { write(measurement.stop) }
        if capabilities && reply {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { self.write([0xAF, 0]) }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.55) {
            if let device = self.device { self.central.cancelPeripheralConnection(device) }
            var result: [String: Any] = ["packets": self.packets, "samples": self.samples,
                "sleepPackets": self.sleepPackets, "waves": self.waves, "firmware": self.firmware, "capabilities": self.capabilityPages]
            if let error { result = ["error": error] }
            guard let data = try? JSONSerialization.data(withJSONObject: result) else { exit(1) }
            FileHandle.standardOutput.write(data)
            exit(0)
        }
    }

    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        guard phase != .closing else { return }
        switch central.state {
        case .poweredOn:
            if let known = central.retrievePeripherals(withIdentifiers: [target]).first {
                connect(known)
            } else {
                central.scanForPeripherals(withServices: nil)
            }
        case .unauthorized: finish("bluetooth_permission")
        case .poweredOff, .unsupported: finish("bluetooth_unavailable")
        default: break
        }
    }

    func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral,
                        advertisementData: [String: Any], rssi RSSI: NSNumber) {
        if peripheral.identifier == target { connect(peripheral) }
    }

    private func connect(_ peripheral: CBPeripheral) {
        guard device == nil, phase == .connecting else { return }
        device = peripheral
        peripheral.delegate = self
        central.stopScan()
        central.connect(peripheral)
    }

    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        guard peripheral.identifier == target, let expected = ProcessInfo.processInfo.environment["OPENBAND_BLE_NAME"], !expected.isEmpty, peripheral.name == expected else { finish("unexpected_device"); return }
        peripheral.discoverServices(measurements[action]?.wave == true ? [serviceID, waveService] : [serviceID])
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        finish("connection_failed")
    }

    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
        finish("disconnected")
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        guard error == nil, let service = peripheral.services?.first(where: { $0.uuid == serviceID })
        else { finish("missing_service"); return }
        if measurements[action]?.wave == true {
            guard let wave = peripheral.services?.first(where: { $0.uuid == waveService })
            else { finish("missing_wave_service"); return }
            peripheral.discoverCharacteristics([waveID], for: wave)
        }
        peripheral.discoverCharacteristics([receiveID, sendID], for: service)
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        let channels = service.characteristics ?? []
        if service.uuid == waveService {
            guard let rx = channels.first(where: { $0.uuid == waveID && $0.properties.contains(.notify) })
            else { finish("missing_wave_channel"); return }
            peripheral.setNotifyValue(true, for: rx)
            return
        }
        guard error == nil,
              let tx = channels.first(where: { $0.uuid == sendID && $0.properties.contains(.writeWithoutResponse) }),
              let rx = channels.first(where: { $0.uuid == receiveID && $0.properties.contains(.notify) })
        else { finish("missing_channels"); return }
        writer = tx
        peripheral.setNotifyValue(true, for: rx)
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateNotificationStateFor channel: CBCharacteristic, error: Error?) {
        guard phase == .connecting else { return }
        guard error == nil, channel.isNotifying else { finish("subscription_failed"); return }
        subscribed.insert(channel.uuid)
        guard subscribed.contains(receiveID),
              measurements[action]?.wave != true || subscribed.contains(waveID) else { return }
        phase = .verifying
        timeout(7, "verification_timeout")
        let now = Date()
        let calendar = Calendar(identifier: .gregorian)
        let parts = calendar.dateComponents([.year, .month, .day, .hour, .minute, .second], from: now)
        let year = parts.year!
        let zone = calendar.timeZone.secondsFromGMT(for: now) / 900
        // Factory PIN, verify-only mode and local clock sync, as in the iOS SDK.
        var frame: [UInt8] = [0xA1, 0, 0, 0, UInt8(year >> 8), UInt8(year & 255),
            UInt8(parts.month!), UInt8(parts.day!), UInt8(parts.hour!), UInt8(parts.minute!),
            UInt8(parts.second!), 1, 1, UInt8(bitPattern: Int8(zone)), 1]
        frame += Array(repeating: 0, count: 5)
        write(frame)
        DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
            guard self.phase == .verifying else { return }
            guard self.reply && self.capabilities else { self.finish("verification_incomplete"); return }
            self.request()
        }
    }

    private func request() {
        timeout(25, "transfer_timeout")
        var frame = [UInt8](repeating: 0, count: 20)
        switch action {
        case _ where measurements[action] != nil:
            phase = .activity
            frame[0] = 0xD5
            frame[1] = 2
        case "battery", "workout", "rr":
            phase = .reading
            switch action {
            case "battery": frame = [0xA0, 0]
            case "workout": frame[0] = 0xD4; frame[1] = day
            case "rr": frame[0] = 0x70; frame[1] = day; frame[2] = 1
            default: finish("invalid_action"); return
            }
        case "sleep", "daily":
            phase = .sleep
            frame = [0xE0, day]
        default:
            phase = .history
            frame[0] = 0xDF
            frame[3] = day
        }
        write(frame)
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor channel: CBCharacteristic, error: Error?) {
        guard error == nil, let data = channel.value, let opcode = data.first else { return }
        let bytes = Array(data)
        if channel.uuid == waveID {
            guard phase == .live, measurements[action]?.wave == true else { return }
            // Ignore no-contact frames so they cannot exhaust the capture window.
            if action == "ecg" {
                guard bytes.count <= 386, bytes.count >= 8, (bytes.count - 5) % 3 == 0 else { return }
                let payload = bytes.dropFirst().dropLast(4)
                if payload.allSatisfy({ $0 == 0 || $0 == 0x80 }) { return }
            }
            waves.append(bytes)
            if waves.count >= 32 { finish() }
            return
        }
        switch (phase, opcode) {
        case (.verifying, 0xA1):
            guard bytes.count >= 20 else { return }
            reply = true
            firmware = bytes[6...8].map { String(format: "%02x", $0) }.joined(separator: ".")
        case (.verifying, 0xA7):
            if bytes.count >= 20 && capabilityPages.count < 8 {
                capabilityPages.append(bytes)
                if bytes[19] == 1 { capabilities = true }
            }
        case (.activity, 0xD5):
            guard bytes.count >= 4, bytes[1] == 2, bytes[2] == 1, bytes.dropFirst(3).allSatisfy({ $0 == 0 })
            else { finish("activity_busy_or_unknown"); return }
            phase = .live
            timeout(32, "no_live_reading")
            guard let measurement = measurements[action] else { finish("invalid_action"); return }
            write(measurement.start)
        case (.live, 0xD0) where action == "live":
            guard bytes.count >= 6, bytes[5] <= 1 else { finish("measurement_unavailable"); return }
            guard (1...254).contains(bytes[1]) else { return }
            samples.append(["time": ISO8601DateFormatter().string(from: Date()), "bpm": Int(bytes[1])])
            if samples.count == 3 { finish() }
        case (.live, 0x80) where action == "oxygen":
            guard bytes.count >= 6, bytes[1] == 1, [0, 4].contains(bytes[2]) else {
                finish("oxygen_unavailable")
                return
            }
            guard (1...100).contains(bytes[3]) else { return }
            samples.append(["time": ISO8601DateFormatter().string(from: Date()), "percent": Int(bytes[3])])
            if samples.count >= 3 || bytes[5] == 100 { finish() }
        case (.live, 0xF1) where action == "motion":
            guard bytes.count > 2 else { return }
            packets.append(bytes)
            if packets.count >= 16 { finish() }
        case (.live, 0x93):
            guard bytes.count >= 6, bytes[1] == measurements[action]?.start[1] else { return }
            if packets.count >= 512 { finish("excessive_packets"); return }
            packets.append(bytes)
            if action == "gsr" && bytes[2] == 1 && bytes[3] == 0 && bytes[4] == 100 { finish() }
            if action == "body_composition" && bytes[2] == 1 && bytes[3] == 1 &&
                bytes[4] > 0 && bytes[4] == bytes[5] { finish() }
        case (.history, 0xDF):
            guard bytes.count >= 4, packets.count < 10000 else { finish("invalid_history"); return }
            packets.append(bytes)
            if bytes[1] == 255 && bytes[2] == 255 { finish() }
        case (.sleep, 0xE0):
            guard bytes.count >= 20, packets.count < 256 else { finish("invalid_sleep"); return }
            packets.append(bytes)
            if bytes[1] == 0 {
                if action != "daily" { finish(); return }
                sleepPackets = packets
                packets = []
                phase = .history
                timeout(30, "transfer_timeout")
                write(padded([0xDF, 0, 0, day]))
            }
        case (.reading, _):
            guard packets.count < 6000 else { finish("transfer_too_large"); return }
            switch (action, opcode) {
            case ("battery", 0xA0):
                packets.append(bytes)
                finish()
            case ("rr", 0x70):
                guard bytes.count >= 20 else { finish("short_packet"); return }
                packets.append(bytes)
                let current = Int(bytes[1]) + 256 * Int(bytes[2])
                let total = Int(bytes[3]) + 256 * Int(bytes[4])
                if current == 0 { finish(); return }
                if bytes[5] == bytes[6] {
                    if current >= total { finish(); return }
                    var next = [UInt8](repeating: 0, count: 20)
                    next[0] = 0x70
                    next[1] = day
                    next[2] = UInt8((current + 1) & 255)
                    next[3] = UInt8((current + 1) >> 8)
                    write(next)
                }
            case ("workout", 0xD4):
                packets.append(bytes)
                guard bytes.count >= 5 else { finish("short_packet"); return }
                if bytes[1] == bytes[3] && bytes[2] == bytes[4] { finish() }
            default: break
            }
        default: break
        }
    }
}

let args = CommandLine.arguments
guard args.count == 4, let target = UUID(uuidString: args[1]),
      measurements[args[2]] != nil ||
        ["history", "daily", "sleep", "battery", "workout", "rr"].contains(args[2]),
      let day = UInt8(args[3]), day <= 6 else { exit(2) }
let lock = open((args[0] as NSString).deletingLastPathComponent + "/band.lock", O_CREAT | O_RDWR, 0o600)
guard lock >= 0, flock(lock, LOCK_EX | LOCK_NB) == 0 else {
    print("{\"error\":\"band_busy\"}")
    exit(0)
}
Band(target: target, action: args[2], day: day).run()
