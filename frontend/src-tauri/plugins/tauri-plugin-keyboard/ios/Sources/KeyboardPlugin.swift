import Tauri
import UIKit
import WebKit

class KeyboardPlugin: Plugin, UIScrollViewDelegate {
  private weak var webView: WKWebView?
  private var loadingObservation: NSKeyValueObservation?
  private var keyboardScreenFrame: CGRect?
  private var lastOverlap: CGFloat = 0
  private var clamping = false

  // Tauri calls load(webview:) again for every web view it creates.
  override func load(webview: WKWebView) {
    guard webView == nil else { return }
    webView = webview
    let scrollView = webview.scrollView
    scrollView.contentInsetAdjustmentBehavior = .never
    scrollView.delegate = self
    scrollView.setContentOffset(.zero, animated: false)
    // A reload starts a document without the inset while the keyboard may still be up.
    loadingObservation = webview.observe(\.isLoading) { [weak self] webView, _ in
      guard let self = self, !webView.isLoading else { return }
      self.evaluate(
        KeyboardPlugin.insetScript(self.lastOverlap, durationMs: 0)
          + KeyboardPlugin.settledScript(self.lastOverlap))
    }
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

  func scrollViewDidScroll(_ scrollView: UIScrollView) {
    guard !clamping, scrollView.contentOffset != .zero else { return }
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
    let css =
      changed
      ? KeyboardPlugin.insetScript(value, durationMs: 0)
      : "document.documentElement.style.setProperty('--keyboard-duration','0ms');"
    evaluate(css + KeyboardPlugin.settledScript(lastOverlap))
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

  private func evaluate(_ script: String) {
    webView?.evaluateJavaScript(script, completionHandler: nil)
  }

  private static func insetScript(_ px: CGFloat, durationMs: Double) -> String {
    return "document.documentElement.style.setProperty('--keyboard-duration','\(durationMs)ms');"
      + "document.documentElement.style.setProperty('--keyboard-inset','\(Double(px))px');"
  }

  private static func settledScript(_ px: CGFloat) -> String {
    return
      "window.dispatchEvent(new CustomEvent('agentrove-keyboard',{detail:{overlap:\(Double(px))}}));"
  }

  private static func endFrame(_ notification: Notification) -> CGRect? {
    return (notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?
      .cgRectValue
  }
}

@_cdecl("init_plugin_keyboard")
func initPlugin() -> Plugin {
  return KeyboardPlugin()
}
