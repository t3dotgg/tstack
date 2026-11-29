// Renders a Markdown excerpt to a PNG for side-by-side picks: headings bold, inline
// Markdown (bold, italics, code, links) styled, tables and code in monospace.
// Usage: render-md <in.md> <out.png> [widthPx]
import AppKit
import Foundation

let args = CommandLine.arguments
let source = try! String(contentsOfFile: args[1], encoding: .utf8)
let width = CGFloat(args.count > 3 ? Double(args[3])! : 1100)
let pad: CGFloat = 36
let body = NSFont.systemFont(ofSize: 17)
let mono = NSFont.monospacedSystemFont(ofSize: 13, weight: .regular)
let ink = NSColor(white: 0.12, alpha: 1)

func inline(_ line: String, font: NSFont) -> NSAttributedString {
  let opts = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
  guard let parsed = try? AttributedString(markdown: line, options: opts) else {
    return NSAttributedString(string: line, attributes: [.font: font, .foregroundColor: ink])
  }
  let out = NSMutableAttributedString(parsed)
  let whole = NSRange(location: 0, length: out.length)
  out.addAttribute(.foregroundColor, value: ink, range: whole)
  out.enumerateAttributes(in: whole) { attrs, range, _ in
    var f = font
    if let intent = attrs[.inlinePresentationIntent] as? UInt {
      let i = InlinePresentationIntent(rawValue: intent)
      if i.contains(.code) { f = NSFont.monospacedSystemFont(ofSize: font.pointSize - 2, weight: .regular) }
      if i.contains(.stronglyEmphasized) { f = NSFontManager.shared.convert(f, toHaveTrait: .boldFontMask) }
      if i.contains(.emphasized) { f = NSFontManager.shared.convert(f, toHaveTrait: .italicFontMask) }
    }
    out.addAttribute(.font, value: f, range: range)
    if attrs[.link] != nil {
      out.addAttribute(.foregroundColor, value: NSColor.systemBlue, range: range)
      out.removeAttribute(.link, range: range)
    }
  }
  return out
}

let doc = NSMutableAttributedString()
var inFence = false
for raw in source.components(separatedBy: "\n") {
  var line = raw
  // Screenshots become their alt text; the picks compare wording and structure.
  line = line.replacingOccurrences(
    of: #"<img [^>]*alt="([^"]*)"[^>]*>"#, with: "[image: $1]", options: .regularExpression)
  line = line.replacingOccurrences(
    of: #"!\[([^\]]*)\]\([^)]*\)"#, with: "[image: $1]", options: .regularExpression)
  let para = NSMutableParagraphStyle()
  para.paragraphSpacing = 6
  if line.hasPrefix("```") {
    inFence.toggle()
    if line.contains("mermaid") { doc.append(inline("*[Mermaid diagram]*", font: body)) }
    doc.append(NSAttributedString(string: "\n"))
    continue
  }
  var piece: NSAttributedString
  if inFence {
    continue
  } else if line.hasPrefix("|") {
    piece = NSAttributedString(string: line, attributes: [.font: mono, .foregroundColor: ink])
  } else if let m = line.range(of: #"^#{1,4} "#, options: .regularExpression) {
    let level = line[m].count - 1
    let size: CGFloat = level <= 2 ? 22 : 19
    piece = inline(String(line[m.upperBound...]), font: NSFont.boldSystemFont(ofSize: size))
    para.paragraphSpacingBefore = 10
  } else {
    piece = inline(line, font: body)
  }
  let m = NSMutableAttributedString(attributedString: piece)
  m.addAttribute(.paragraphStyle, value: para, range: NSRange(location: 0, length: m.length))
  doc.append(m)
  doc.append(NSAttributedString(string: "\n"))
}

let textWidth = width - pad * 2
let bounds = doc.boundingRect(
  with: NSSize(width: textWidth, height: .greatestFiniteMagnitude),
  options: [.usesLineFragmentOrigin, .usesFontLeading])
let height = ceil(bounds.height) + pad * 2
let rep = NSBitmapImageRep(
  bitmapDataPlanes: nil, pixelsWide: Int(width), pixelsHigh: Int(height), bitsPerSample: 8,
  samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
  bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
NSColor.white.setFill()
NSRect(x: 0, y: 0, width: width, height: height).fill()
doc.draw(with: NSRect(x: pad, y: pad, width: textWidth, height: height - pad * 2),
         options: [.usesLineFragmentOrigin, .usesFontLeading])
NSGraphicsContext.restoreGraphicsState()
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: args[2]))
