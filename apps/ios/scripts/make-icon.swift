// Draws a placeholder app icon: a white SF Symbol on a teal gradient.
//   swift scripts/make-icon.swift <symbol> <output.png>
import AppKit

let args = CommandLine.arguments
let symbol = args.count > 1 ? args[1] : "cloud.fill"
let output = args.count > 2 ? args[2] : "AppIcon.png"
let size = 1024
let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8,
                           samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                           bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
let rect = NSRect(x: 0, y: 0, width: size, height: size)
NSGradient(starting: NSColor(srgbRed: 0.18, green: 0.83, blue: 0.75, alpha: 1),
           ending: NSColor(srgbRed: 0.03, green: 0.45, blue: 0.43, alpha: 1))!.draw(in: rect, angle: -90)
let config = NSImage.SymbolConfiguration(pointSize: 560, weight: .regular)
    .applying(.init(paletteColors: [.white]))
let image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)!.withSymbolConfiguration(config)!
let fit = image.size
image.draw(in: NSRect(x: (Double(size) - fit.width) / 2, y: (Double(size) - fit.height) / 2 - 20, width: fit.width, height: fit.height))
NSGraphicsContext.restoreGraphicsState()
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: output))
