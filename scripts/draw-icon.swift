import AppKit
import Foundation

// The panel, Finder, Chrome and menu bar all use the paths from the same UI symbol.
func error(_ reason: String) -> NSError {
    NSError(domain: "TabMemory.Icon", code: 1, userInfo: [NSLocalizedDescriptionKey: reason])
}

func prismPaths(in project: URL) throws -> String {
    let html = try String(contentsOf: project.appendingPathComponent("ui/index.html"), encoding: .utf8)
    let regex = try NSRegularExpression(pattern: #"<symbol\b[^>]*\bid="prism-mark"[^>]*>([\s\S]*?)</symbol>"#)
    guard let match = regex.firstMatch(in: html, range: NSRange(html.startIndex..., in: html)),
          let range = Range(match.range(at: 1), in: html) else {
        throw error("Missing #prism-mark symbol in ui/index.html.")
    }
    return String(html[range])
}

func imageData(paths: String, size: Int, template: Bool) throws -> Data {
    let small = size <= 32
    let weight = template || small ? 2.05 : 1.55
    let placement = template ? "" : (small ? "translate(.96 .96) scale(.92)" : "translate(2.16 2.16) scale(.82)")
    let tile = template ? "" : """
      <rect x=".7" y=".7" width="22.6" height="22.6" rx="5.2" fill="black"
            stroke="#343434" stroke-width=".35"/>
      """
    let svg = """
    <svg xmlns="http://www.w3.org/2000/svg" width="\(size)" height="\(size)" viewBox="0 0 24 24">
      \(tile)<g transform="\(placement)" fill="none" stroke="white" stroke-width="\(weight)"
           stroke-linecap="round" stroke-linejoin="round">\(paths)</g>
    </svg>
    """
    // Rasterize a neutral coverage mask. Interpolating the colors with integers below
    // keeps gradient pixels identical on Intel and Apple Silicon.
    guard let image = NSImage(data: Data(svg.utf8)), let tiff = image.tiffRepresentation,
          let mask = NSBitmapImageRep(data: tiff)?.cgImage,
          mask.width == size, mask.height == size,
          let output = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size,
                                        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                        colorSpaceName: .deviceRGB, bitmapFormat: .alphaNonpremultiplied,
                                        bytesPerRow: size * 4, bitsPerPixel: 32),
          let pixels = output.bitmapData,
          let context = CGContext(data: pixels, width: size, height: size, bitsPerComponent: 8,
                                  bytesPerRow: size * 4, space: CGColorSpaceCreateDeviceRGB(),
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
        throw error("Could not rasterize a \(size)-pixel icon.")
    }
    context.draw(mask, in: CGRect(x: 0, y: 0, width: size, height: size))

    let length = 2 * (size - 1)
    func gradient(_ start: [Int], _ end: [Int]) -> [[Int]] {
        (0...length).map { step in
            (0..<3).map { channel in
                (start[channel] * (length - step) + end[channel] * step + length / 2) / length
            }
        }
    }
    let tileColors = gradient([37, 65, 74], [32, 31, 51])
    let glassColors = gradient([157, 255, 224], [213, 177, 255])
    for y in 0..<size {
        for x in 0..<size {
            let p = (y * size + x) * 4
            let alpha = Int(pixels[p + 3])
            let ink = Int(pixels[p])
            for channel in 0..<3 {
                if template || alpha == 0 {
                    pixels[p + channel] = 0
                } else {
                    let base = tileColors[x + y][channel]
                    let stroke = glassColors[x + y][channel]
                    pixels[p + channel] = UInt8((base * (alpha - ink) + stroke * ink + alpha / 2) / alpha)
                }
            }
        }
    }
    guard let png = output.representation(using: .png, properties: [:]) else {
        throw error("Could not encode a \(size)-pixel icon.")
    }
    return png
}

// Windows Vista and later accept PNG frames in an ICO. Each directory entry is 16 bytes.
func windowsIcon(frames: [(size: Int, png: Data)]) -> Data {
    var directory = Data()
    func appendLE<T: FixedWidthInteger>(_ value: T) {
        var littleEndian = value.littleEndian
        withUnsafeBytes(of: &littleEndian) { directory.append(contentsOf: $0) }
    }
    appendLE(UInt16(0))
    appendLE(UInt16(1))
    appendLE(UInt16(frames.count))
    var offset = 6 + 16 * frames.count
    for (size, png) in frames {
        let dimension = size == 256 ? UInt8(0) : UInt8(size)
        directory.append(contentsOf: [dimension, dimension, 0, 0])
        appendLE(UInt16(1))
        appendLE(UInt16(32))
        appendLE(UInt32(png.count))
        appendLE(UInt32(offset))
        offset += png.count
    }
    for (_, png) in frames { directory.append(png) }
    return directory
}

func writeIfChanged(_ data: Data, to url: URL) throws {
    if (try? Data(contentsOf: url)) != data {
        try data.write(to: url, options: .atomic)
    }
}

func generate() throws {
    guard CommandLine.arguments.count == 3 else {
        throw error("Usage: swift scripts/draw-icon.swift PROJECT ICONSET_DIRECTORY")
    }
    let project = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
    let iconset = URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)
    let native = project.appendingPathComponent("src-tauri/icons", isDirectory: true)
    let extensionFiles = project.appendingPathComponent("extension", isDirectory: true)
    let paths = try prismPaths(in: project)
    try FileManager.default.createDirectory(at: iconset, withIntermediateDirectories: true)
    var icons: [Int: Data] = [:]
    for size in [16, 32, 48, 64, 128, 256, 512, 1024] {
        icons[size] = try imageData(paths: paths, size: size, template: false)
    }
    for size in [16, 32, 48, 128] {
        try writeIfChanged(icons[size]!, to: extensionFiles.appendingPathComponent("icon-\(size).png"))
    }
    try writeIfChanged(icons[128]!, to: native.appendingPathComponent("icon.png"))
    let frames = [16, 32, 48, 64, 128, 256].map { (size: $0, png: icons[$0]!) }
    try writeIfChanged(windowsIcon(frames: frames), to: native.appendingPathComponent("icon.ico"))
    try writeIfChanged(imageData(paths: paths, size: 44, template: true),
                       to: native.appendingPathComponent("tray-template.png"))
    for size in [16, 32, 128, 256, 512] {
        try writeIfChanged(icons[size]!, to: iconset.appendingPathComponent("icon_\(size)x\(size).png"))
        try writeIfChanged(icons[size * 2]!, to: iconset.appendingPathComponent("icon_\(size)x\(size)@2x.png"))
    }
}

do { try generate() }
catch { FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8)); exit(1) }
