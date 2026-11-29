// Marks the defect on a "Before — bug" screenshot in the house style: 8 px red outlines
// around each defect, and one bold red label on a dark rounded box.
//
// Usage:
//   swift annotate-before.swift <in.png> <out.png> "<label>" <labelX> <labelY> <labelW> <labelH> <x,y,w,h>...
//
// Coordinates are image pixels, origin at the top left. Place the label over empty or
// irrelevant UI (a status bar, an empty pane), never over the defect it describes.
// macOS only (AppKit).
import AppKit

let a = CommandLine.arguments
guard a.count >= 9, let img = NSImage(contentsOfFile: a[1]), let rep = img.representations.first
else {
  FileHandle.standardError.write(
    "usage: annotate-before.swift in.png out.png label lx ly lw lh x,y,w,h...\n".data(using: .utf8)!)
  exit(2)
}
let W = rep.pixelsWide, H = rep.pixelsHigh
let out = NSBitmapImageRep(
  bitmapDataPlanes: nil, pixelsWide: W, pixelsHigh: H, bitsPerSample: 8, samplesPerPixel: 4,
  hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: out)
img.draw(in: NSRect(x: 0, y: 0, width: W, height: H))

// AppKit's origin is bottom left; screenshots are measured from the top left.
func rect(_ x: Double, _ y: Double, _ w: Double, _ h: Double) -> NSRect {
  NSRect(x: x, y: Double(H) - y - h, width: w, height: h)
}

NSColor.systemRed.setStroke()
for spec in a[8...] {
  let v = spec.split(separator: ",").compactMap { Double($0) }
  guard v.count == 4 else { fatalError("outline must be x,y,w,h: \(spec)") }
  let path = NSBezierPath(rect: rect(v[0], v[1], v[2], v[3]))
  path.lineWidth = 8
  path.stroke()
}

let box = rect(Double(a[4])!, Double(a[5])!, Double(a[6])!, Double(a[7])!)
NSColor(white: 0, alpha: 0.88).setFill()
NSBezierPath(roundedRect: box, xRadius: 12, yRadius: 12).fill()
let style = NSMutableParagraphStyle()
style.alignment = .center
let label = NSAttributedString(
  string: a[3],
  attributes: [
    .font: NSFont.boldSystemFont(ofSize: 42), .foregroundColor: NSColor.systemRed,
    .paragraphStyle: style,
  ])
let textHeight = label.boundingRect(with: box.size, options: [.usesLineFragmentOrigin]).height
label.draw(
  in: NSRect(x: box.minX + 12, y: box.midY - textHeight / 2, width: box.width - 24, height: textHeight))
NSGraphicsContext.restoreGraphicsState()
try! out.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: a[2]))
