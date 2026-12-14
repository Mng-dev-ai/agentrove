import Tauri
import UIKit
import WebKit

class KeyboardPlugin: Plugin, WKScriptMessageHandler, UIScrollViewDelegate {
  private static let modes: Set<String> = ["off", "resize", "inset"]

  private weak var webView: WKWebView?
  private var mode = "off"
  private var keyboardScreenFrame: CGRect?
  private var lastOverlap: CGFloat = 0
  private var tid = 0
  private var clamps = 0
  private var maxOffsetY: CGFloat = 0

  private var resizeConstraints: [NSLayoutConstraint] = []
  private var savedFollowsUndockedKeyboard = true
  private var savedUsesBottomSafeArea = true

  private weak var savedScrollDelegate: UIScrollViewDelegate?
  private var savedInsetAdjustment: UIScrollView.ContentInsetAdjustmentBehavior = .automatic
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
    guard message.frameInfo.isMainFrame, message.webView === webView,
      let body = message.body as? [String: Any],
      let requested = body["mode"] as? String,
      KeyboardPlugin.modes.contains(requested)
    else { return }
    setMode(requested)
  }

  private func setMode(_ requested: String) {
    teardown()
    var installed = true
    var reason = ""
    if requested == "resize" {
      (installed, reason) = installResize()
    } else if requested == "inset" {
      (installed, reason) = installInset()
    }
    mode = installed ? requested : "off"
    evaluate(
      eventScript(
        "ack",
        [
          "requested": requested,
          "installed": installed,
          "reason": reason,
          "ios": UIDevice.current.systemVersion,
        ]))
  }

  private func teardown() {
    if mode == "resize" {
      teardownResize()
    } else if mode == "inset" {
      teardownInset()
    }
    mode = "off"
  }

  private func installResize() -> (Bool, String) {
    guard #available(iOS 17.0, *) else { return (false, "resize needs iOS 17") }
    guard let webView = webView, let parent = webView.superview else {
      return (false, "no web view superview")
    }
    let guide = parent.keyboardLayoutGuide
    savedFollowsUndockedKeyboard = guide.followsUndockedKeyboard
    savedUsesBottomSafeArea = guide.usesBottomSafeArea
    guide.followsUndockedKeyboard = false
    guide.usesBottomSafeArea = false
    webView.translatesAutoresizingMaskIntoConstraints = false
    resizeConstraints = [
      webView.topAnchor.constraint(equalTo: parent.topAnchor),
      webView.leadingAnchor.constraint(equalTo: parent.leadingAnchor),
      webView.trailingAnchor.constraint(equalTo: parent.trailingAnchor),
      webView.bottomAnchor.constraint(equalTo: guide.topAnchor),
    ]
    NSLayoutConstraint.activate(resizeConstraints)
    parent.layoutIfNeeded()
    return (true, "")
  }

  private func teardownResize() {
    NSLayoutConstraint.deactivate(resizeConstraints)
    resizeConstraints = []
    guard #available(iOS 17.0, *) else { return }
    guard let webView = webView, let parent = webView.superview else { return }
    let guide = parent.keyboardLayoutGuide
    guide.followsUndockedKeyboard = savedFollowsUndockedKeyboard
    guide.usesBottomSafeArea = savedUsesBottomSafeArea
    webView.translatesAutoresizingMaskIntoConstraints = true
    webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    webView.frame = parent.bounds
  }

  private func installInset() -> (Bool, String) {
    guard let webView = webView else { return (false, "no web view") }
    let scrollView = webView.scrollView
    savedScrollDelegate = scrollView.delegate
    savedInsetAdjustment = scrollView.contentInsetAdjustmentBehavior
    scrollView.contentInsetAdjustmentBehavior = .never
    scrollView.delegate = self
    scrollView.setContentOffset(.zero, animated: false)
    lastOverlap = overlap()
    evaluate(KeyboardPlugin.insetScript(lastOverlap, durationMs: 0))
    return (true, "")
  }

  private func teardownInset() {
    guard let webView = webView else { return }
    let scrollView = webView.scrollView
    scrollView.delegate = savedScrollDelegate
    scrollView.contentInsetAdjustmentBehavior = savedInsetAdjustment
    evaluate(
      "document.documentElement.style.removeProperty('--keyboard-inset');"
        + "document.documentElement.style.removeProperty('--keyboard-duration');")
  }

  func scrollViewDidScroll(_ scrollView: UIScrollView) {
    guard mode == "inset", !clamping, scrollView.contentOffset != .zero else { return }
    clamps += 1
    maxOffsetY = max(maxOffsetY, abs(scrollView.contentOffset.y))
    clamping = true
    scrollView.setContentOffset(.zero, animated: false)
    clamping = false
  }

  @objc private func keyboardWillChange(_ notification: Notification) {
    let hiding = notification.name == UIResponder.keyboardWillHideNotification
    keyboardScreenFrame = hiding ? nil : KeyboardPlugin.endFrame(notification)
    let duration =
      (notification.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? NSNumber)?
      .doubleValue ?? 0.25
    let durationMs = duration * 1000
    let value = overlap()
    let changed = abs(value - lastOverlap) >= 1
    lastOverlap = value
    if changed {
      tid += 1
    }
    let css =
      mode == "inset" && changed ? KeyboardPlugin.insetScript(value, durationMs: durationMs) : ""
    var detail = diagnostics()
    detail["overlap"] = KeyboardPlugin.number(Double(value))
    detail["durationMs"] = KeyboardPlugin.number(durationMs)
    detail["changed"] = changed
    detail["hiding"] = hiding
    evaluate(css + eventScript("will", detail))
  }

  @objc private func keyboardDidChange(_ notification: Notification) {
    keyboardScreenFrame = KeyboardPlugin.endFrame(notification)
    let value = overlap()
    let changed = abs(value - lastOverlap) >= 1
    if changed {
      lastOverlap = value
    }
    var css = ""
    if mode == "inset" {
      css =
        changed
        ? KeyboardPlugin.insetScript(value, durationMs: 0)
        : "document.documentElement.style.setProperty('--keyboard-duration','0ms');"
    }
    var detail = diagnostics()
    detail["overlap"] = KeyboardPlugin.number(Double(value))
    detail["changed"] = changed
    evaluate(css + eventScript("did", detail))
    clamps = 0
    maxOffsetY = 0
  }

  private func diagnostics() -> [String: Any] {
    let frame = keyboardScreenFrame ?? .zero
    return [
      "tid": tid,
      "clamps": clamps,
      "maxOffsetY": KeyboardPlugin.number(Double(maxOffsetY)),
      "offsetY": KeyboardPlugin.number(Double(webView?.scrollView.contentOffset.y ?? 0)),
      "endFrame": [frame.origin.x, frame.origin.y, frame.width, frame.height].map {
        KeyboardPlugin.number(Double($0))
      },
    ]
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
    detail["mode"] = mode
    detail["nativeMs"] = Date().timeIntervalSince1970 * 1000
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
