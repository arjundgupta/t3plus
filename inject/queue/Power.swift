import Foundation
import IOKit.ps
import IOKit.pwr_mgt

let canSystemSleepMessage: UInt32 = 0xE000_0270
let systemWillSleepMessage: UInt32 = 0xE000_0280
let systemHasPoweredOnMessage: UInt32 = 0xE000_0300

var reportedAC: Bool?
var rootPort: io_connect_t = 0
var notifyPort: IONotificationPortRef?
var notifier: io_object_t = 0

@Sendable func emit(_ message: [String: Any]) {
  guard var data = try? JSONSerialization.data(withJSONObject: message) else { return }
  data.append(10)
  FileHandle.standardOutput.write(data)
}

func isOnAC() -> Bool {
  let info = IOPSCopyPowerSourcesInfo().takeRetainedValue()
  return IOPSGetProvidingPowerSourceType(info).takeUnretainedValue() as String == "AC Power"
}

func reportPower(always: Bool) {
  let ac = isOnAC()
  if always || ac != reportedAC {
    reportedAC = ac
    emit(["type": "power", "ac": ac])
  }
}

rootPort = IORegisterForSystemPower(nil, &notifyPort, { _, _, messageType, argument in
  switch messageType {
  case canSystemSleepMessage:
    IOAllowPowerChange(rootPort, Int(bitPattern: argument))
  case systemWillSleepMessage:
    emit(["type": "sleep"])
    IOAllowPowerChange(rootPort, Int(bitPattern: argument))
  case systemHasPoweredOnMessage:
    reportResources()
    reportPower(always: true)
    emit(["type": "wake"])
  default:
    break
  }
}, &notifier)

guard rootPort != 0, let port = notifyPort else {
  FileHandle.standardError.write(Data("IORegisterForSystemPower failed\n".utf8))
  exit(1)
}
CFRunLoopAddSource(
  CFRunLoopGetMain(), IONotificationPortGetRunLoopSource(port).takeUnretainedValue(),
  .defaultMode)

guard let source = IOPSNotificationCreateRunLoopSource({ _ in reportPower(always: false) }, nil) else { exit(1) }
CFRunLoopAddSource(CFRunLoopGetMain(), source.takeRetainedValue(), .defaultMode)

var previousTicks: [UInt32]?

@Sendable func cpuTicks() -> [UInt32]? {
  var info = host_cpu_load_info()
  var count = mach_msg_type_number_t(MemoryLayout<host_cpu_load_info>.stride / MemoryLayout<integer_t>.stride)
  let result = withUnsafeMutablePointer(to: &info) {
    $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
      host_statistics(mach_host_self(), HOST_CPU_LOAD_INFO, $0, &count)
    }
  }
  guard result == KERN_SUCCESS else { return nil }
  return [info.cpu_ticks.0, info.cpu_ticks.1, info.cpu_ticks.2, info.cpu_ticks.3]
}

@Sendable func cpuPercent() -> Int {
  guard let ticks = cpuTicks() else { return 0 }
  defer { previousTicks = ticks }
  guard let before = previousTicks else { return 0 }
  let delta = zip(ticks, before).map { Double($0 &- $1) }
  let total = delta.reduce(0, +)
  guard total > 0 else { return 0 }
  let idle = delta[Int(CPU_STATE_IDLE)]
  return min(100, max(0, Int(((total - idle) / total * 100).rounded())))
}

@Sendable func memoryPressure() -> String {
  var level: Int32 = 0
  var size = MemoryLayout<Int32>.size
  guard sysctlbyname("kern.memorystatus_vm_pressure_level", &level, &size, nil, 0) == 0 else { return "normal" }
  switch level {
  case 4: return "critical"
  case 2: return "warning"
  default: return "normal"
  }
}

@Sendable func freeMB() -> Int {
  var stats = vm_statistics64()
  var count = mach_msg_type_number_t(MemoryLayout<vm_statistics64>.stride / MemoryLayout<integer_t>.stride)
  let result = withUnsafeMutablePointer(to: &stats) {
    $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
      host_statistics64(mach_host_self(), HOST_VM_INFO64, $0, &count)
    }
  }
  guard result == KERN_SUCCESS else { return 0 }
  let pages = UInt64(stats.free_count) + UInt64(stats.inactive_count) + UInt64(stats.purgeable_count)
  return Int(pages * UInt64(vm_kernel_page_size) / 1_048_576)
}

@Sendable func thermalState() -> String {
  switch ProcessInfo.processInfo.thermalState {
  case .fair: return "fair"
  case .serious: return "serious"
  case .critical: return "critical"
  default: return "nominal"
  }
}

@Sendable func batteryPercent() -> Int {
  let info = IOPSCopyPowerSourcesInfo().takeRetainedValue()
  let sources = IOPSCopyPowerSourcesList(info).takeRetainedValue() as [CFTypeRef]
  for source in sources {
    guard let description = IOPSGetPowerSourceDescription(info, source)?.takeUnretainedValue() as? [String: Any],
      description[kIOPSTypeKey] as? String == kIOPSInternalBatteryType,
      let current = description[kIOPSCurrentCapacityKey] as? Int,
      let maximum = description[kIOPSMaxCapacityKey] as? Int, maximum > 0
    else { continue }
    return min(100, max(0, current * 100 / maximum))
  }
  return 100
}

@Sendable func gpuBusy() -> Bool {
  var iterator: io_iterator_t = 0
  guard IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching("IOAccelerator"), &iterator) == KERN_SUCCESS else { return false }
  defer { IOObjectRelease(iterator) }
  var busy = false
  var service = IOIteratorNext(iterator)
  while service != 0 {
    if let stats = IORegistryEntryCreateCFProperty(service, "PerformanceStatistics" as CFString, kCFAllocatorDefault, 0)?
      .takeRetainedValue() as? [String: Any],
      let utilization = stats["Device Utilization %"] as? Int, utilization >= 50
    {
      busy = true
    }
    IOObjectRelease(service)
    service = IOIteratorNext(iterator)
  }
  return busy
}

@Sendable func reportResources() {
  emit([
    "type": "resources",
    "cpu": cpuPercent(),
    "memory": memoryPressure(),
    "thermal": thermalState(),
    "battery": batteryPercent(),
    "gpu": gpuBusy(),
    "freeMB": freeMB(),
    "cores": ProcessInfo.processInfo.activeProcessorCount,
  ])
}

let resourceInterval = Double(ProcessInfo.processInfo.environment["POWER_RESOURCE_SECONDS"] ?? "") ?? 15
previousTicks = cpuTicks()
// Don't dispatch from a saved queue until battery and pressure are known.
reportResources()
reportPower(always: true)
let resourceTimer = Timer(fire: Date().addingTimeInterval(1), interval: max(1, resourceInterval), repeats: true) { _ in
  reportResources()
}
RunLoop.main.add(resourceTimer, forMode: .default)
NotificationCenter.default.addObserver(
  forName: ProcessInfo.thermalStateDidChangeNotification, object: nil, queue: .main
) { _ in reportResources() }

Thread.detachNewThread {
  while !FileHandle.standardInput.availableData.isEmpty {}
  exit(0)
}

CFRunLoopRun()
