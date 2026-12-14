import Tauri
import UIKit
import WebKit

class KeyboardPlugin: Plugin, WKScriptMessageHandler, UIScrollViewDelegate {
  private weak var webView: WKWebView?
  private var installed = false
  private var keyboardScreenFrame: CGRect?
  private var lastOverlap: CGFloat = 0
  private var clamping = false

  // Tauri calls load(webview:) again for every web view it creates.
  override func load(webview: WKWebView) {
    guard webView == nil else { return }
    webView = webview
    webview.configuration.userContentController.add(self, name: "agentroveKeyboard")
    let center = NotificationCenter.default
    center.addObserver(
      self, selector: #selector(keyboardWillChange(_:)),
      name: UIResponder.keyboardWillChangeFrameNotification, object: nil)
    center.addObserver(
      self, selector: #selector(keyboardWillChange(_:)),
      name: UIResponder.keyboardWillHideNotification, object: nil)
    center.addObserver(
      self, selector: #selector(keyboardDidChange(_:)),
      name: UIResponder.keyboardDidChangeFrameNotification, object: nil)
  }

  func userContentController(
    _ userContentController: WKUserContentController, didReceive message: WKScriptMessage
  ) {
    guard message.frameInfo.isMainFrame, message.webView === webView else { return }
    install()
  }

  // A reload sends another hello: the scroll view stays installed and the new document
  // gets the current inset and the ack.
  private func install() {
    guard let webView = webView else { return }
    guard webView.superview != nil else {
      evaluate(eventScript("ack", ["installed": false, "reason": "web view has no superview"]))
      return
    }
    if !installed {
      let scrollView = webView.scrollView
      scrollView.contentInsetAdjustmentBehavior = .never
      scrollView.delegate = self
      scrollView.setContentOffset(.zero, animated: false)
      installed = true
    }
    lastOverlap = overlap()
    evaluate(
      KeyboardPlugin.insetScript(lastOverlap, durationMs: 0)
        + eventScript("ack", ["installed": true, "reason": ""]))
  }

  func scrollViewDidScroll(_ scrollView: UIScrollView) {
    guard installed, !clamping, scrollView.contentOffset != .zero else { return }
    clamping = true
    scrollView.setContentOffset(.zero, animated: false)
    clamping = false
  }

  @objc private func keyboardWillChange(_ notification: Notification) {
    let hiding = notification.name == UIResponder.keyboardWillHideNotification
    keyboardScreenFrame = hiding ? nil : KeyboardPlugin.endFrame(notification)
    let value = overlap()
    guard abs(value - lastOverlap) >= 1 else { return }
    lastOverlap = value
    guard installed else { return }
    let duration =
      (notification.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? NSNumber)?
      .doubleValue ?? 0.25
    evaluate(KeyboardPlugin.insetScript(value, durationMs: duration * 1000))
  }

  @objc private func keyboardDidChange(_ notification: Notification) {
    keyboardScreenFrame = KeyboardPlugin.endFrame(notification)
    let value = overlap()
    let changed = abs(value - lastOverlap) >= 1
    if changed {
      lastOverlap = value
    }
    guard installed else { return }
    let css =
      changed
      ? KeyboardPlugin.insetScript(value, durationMs: 0)
      : "document.documentElement.style.setProperty('--keyboard-duration','0ms');"
    evaluate(css + eventScript("did", ["overlap": KeyboardPlugin.number(Double(value))]))
  }

  private func overlap() -> CGFloat {
    guard let frame = keyboardScreenFrame, !frame.isEmpty,
      let parent = webView?.superview, let window = parent.window
    else { return 0 }
    let keyboard = parent.convert(frame, from: window.screen.coordinateSpace)
    let bounds = parent.bounds
    let covered = keyboard.intersection(bounds)
    guard !covered.isNull, covered.maxY >= bounds.maxY - 1, covered.minX <= bounds.minX + 1,
      covered.maxX >= bounds.maxX - 1
    else { return 0 }
    return covered.height
  }

  private func eventScript(_ type: String, _ data: [String: Any]) -> String {
    var detail = data
    detail["type"] = type
    guard let json = try? JSONSerialization.data(withJSONObject: detail),
      let text = String(data: json, encoding: .utf8)
    else { return "" }
    return "window.dispatchEvent(new CustomEvent('agentrove-keyboard',{detail:\(text)}));"
  }

  private func evaluate(_ script: String) {
    guard !script.isEmpty else { return }
    webView?.evaluateJavaScript(script, completionHandler: nil)
  }

  private static func insetScript(_ px: CGFloat, durationMs: Double) -> String {
    return "document.documentElement.style.setProperty('--keyboard-duration','\(durationMs)ms');"
      + "document.documentElement.style.setProperty('--keyboard-inset','\(Double(px))px');"
  }

  private static func endFrame(_ notification: Notification) -> CGRect? {
    return (notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?
      .cgRectValue
  }

  // JSONSerialization raises an uncatchable exception on NaN or infinity.
  private static func number(_ value: Double) -> Double {
    return value.isFinite ? value : -1
  }
}

@_cdecl("init_plugin_keyboard")
func initPlugin() -> Plugin {
  return KeyboardPlugin()
}
