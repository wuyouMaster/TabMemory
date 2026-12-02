import AppKit
import Foundation

// The panel, Finder, Chrome and menu bar all use the paths from the same UI symbol.
func error(_ reason: String) -> NSError {
    NSError(domain: "TabMemory.Icon", code: 1, userInfo: [NSLocalizedDescriptionKey: reason])
}

func activityPaths(in project: URL) throws -> String {
    let html = try String(contentsOf: project.appendingPathComponent("ui/index.html"), encoding: .utf8)
    let regex = try NSRegularExpression(pattern: #"<symbol\b[^>]*\bid="activity"[^>]*>([\s\S]*?)</symbol>"#)
    guard let match = regex.firstMatch(in: html, range: NSRange(html.startIndex..., in: html)),
          let range = Range(match.range(at: 1), in: html) else {
        throw error("Missing #activity symbol in ui/index.html.")
    }
    return String(html[range])
}

func imageData(paths: String, size: Int, template: Bool) throws -> Data {
    let small = size <= 32
    let ink = template ? "#000000" : "url(#orbit)"
    let pulse = template ? "#000000" : "#e9fcff"
    var mark = paths.replacingOccurrences(of: "currentColor", with: ink)
        .replacingOccurrences(of: #"var\(--orbit-pulse,[^)]*\)"#, with: pulse, options: .regularExpression)
    if template || small {
        // Transparent open space keeps the falling edge of the pulse legible at toolbar sizes.
        mark = mark.replacingOccurrences(of: #"opacity=".28""#, with: #"opacity="0""#)
            .replacingOccurrences(of: #"opacity=".72""#, with: #"opacity="1""#)
    }
    let defs = """
    <defs>
      <linearGradient id="tile" x1="0%" y1="100%" x2="100%" y2="0%">
        <stop stop-color="#08132b"/><stop offset=".55" stop-color="#1c2754"/><stop offset="1" stop-color="#4b3977"/>
      </linearGradient>
      <linearGradient id="orbit" x1="0%" y1="100%" x2="100%" y2="0%">
        <stop stop-color="#65edff"/><stop offset=".52" stop-color="#71bbff"/><stop offset="1" stop-color="#c9a6ff"/>
      </linearGradient>
    </defs>
    """
    let tile: String
    let transform: String
    if template {
        tile = ""
        transform = "translate(1 1) scale(.97)"
    } else {
        let inset = small ? 1.2 : 2.8
        let side = 40 - 2 * inset
        tile = """
        <rect x="\(inset)" y="\(inset)" width="\(side)" height="\(side)" rx="7.8"
              fill="url(#tile)" stroke="#6375a3" stroke-width=".35"/>
        """
        transform = small ? "translate(3.1 3.6) scale(.87)" : "translate(4.8 5.0) scale(.78)"
    }
    let svg = """
    <svg xmlns="http://www.w3.org/2000/svg" width="\(size)" height="\(size)" viewBox="0 0 40 40">
      \(defs)\(tile)<g transform="\(transform)">\(mark)</g>
    </svg>
    """
    guard let image = NSImage(data: Data(svg.utf8)), let tiff = image.tiffRepresentation,
          let raster = NSBitmapImageRep(data: tiff),
          raster.pixelsWide == size, raster.pixelsHigh == size,
          let png = raster.representation(using: .png, properties: [:]) else {
        throw error("Could not rasterize a \(size)-pixel icon.")
    }
    return png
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
    let paths = try activityPaths(in: project)
    try FileManager.default.createDirectory(at: iconset, withIntermediateDirectories: true)
    var icons: [Int: Data] = [:]
    for size in [16, 32, 48, 64, 128, 256, 512, 1024] {
        icons[size] = try imageData(paths: paths, size: size, template: false)
    }
    for size in [16, 32, 48, 128] {
        try writeIfChanged(icons[size]!, to: extensionFiles.appendingPathComponent("icon-\(size).png"))
    }
    try writeIfChanged(icons[128]!, to: native.appendingPathComponent("icon.png"))
    try writeIfChanged(imageData(paths: paths, size: 44, template: true),
                       to: native.appendingPathComponent("tray-template.png"))
    for size in [16, 32, 128, 256, 512] {
        try writeIfChanged(icons[size]!, to: iconset.appendingPathComponent("icon_\(size)x\(size).png"))
        try writeIfChanged(icons[size * 2]!, to: iconset.appendingPathComponent("icon_\(size)x\(size)@2x.png"))
    }
}

do { try generate() }
catch { FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8)); exit(1) }
