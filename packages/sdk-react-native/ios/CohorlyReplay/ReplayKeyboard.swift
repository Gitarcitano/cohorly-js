// Session replay recorder: copied byte for byte into packages/sdk-react-native/ios/CohorlyReplay/.
// Edit it here, then run `pnpm --filter @cohorly/react-native sync:replay`; see ReplayRecorderTypes.swift.

// The software keyboard in the mobile replay format (VEL-2228): the `keyboard` custom event
// of docs/SESSION-REPLAY.md ("Events", type 5). Not from PostHog; the rules follow the Android
// recorder of this repo (sdks/android/cohorly-replay, Keyboard.kt): only a change is sent,
// and an open keyboard again after every full snapshot.

import CoreGraphics
import Foundation
#if os(iOS)
import UIKit
#endif

/// The keyboard on screen: `height` in points, 0 when closed.
struct ReplayKeyboardState: Equatable, Sendable {
    var open: Bool
    var height: Int

    static let closed = ReplayKeyboardState(open: false, height: 0)

    /// How far (points) the keyboard's bottom edge may stop above the
    /// window's and still count as docked (rounding in the conversion).
    static let edgeTolerance: CGFloat = 1

    /// The keyboard of `keyboardFrame` (in the recorded window's
    /// coordinates) over a window of `windowBounds`: open when its bottom
    /// edge reaches the window's bottom and the part over the window is
    /// taller than 0 (that height, rounded down to whole points); closed
    /// otherwise, so a floating or split iPad keyboard reads as closed, as
    /// on Android (the player draws it docked at the bottom).
    static func of(keyboardFrame frame: CGRect, windowBounds bounds: CGRect) -> ReplayKeyboardState {
        guard !frame.isNull, !frame.isInfinite, !bounds.isNull, !bounds.isInfinite,
              frame.maxY >= bounds.maxY - edgeTolerance,
              frame.maxX > bounds.minX, frame.minX < bounds.maxX
        else { return .closed }
        let visible = min(frame.maxY, bounds.maxY) - max(frame.minY, bounds.minY)
        guard visible.isFinite, visible > 0, visible < CGFloat(Int.max) else { return .closed }
        let height = Int(visible.rounded(.down))
        return height > 0 ? ReplayKeyboardState(open: true, height: height) : .closed
    }
}

/// Where the keyboard is read from (main thread): `start(onChange:)` with
/// the recorder's triggers, `stop()` with them, `current()` with every
/// capture. `onChange` runs on every keyboard notification, so a still
/// screen (in backoff) still captures the keyboard's change.
protocol ReplayKeyboardSource: AnyObject {
    func start(onChange: @escaping () -> Void)
    func stop()
    func current() -> ReplayKeyboardState
}

/// Keeps the keyboard's last end frame from the keyboard notifications
/// (shown, hidden, frame changed) and resolves it into a state when a
/// capture asks. Reading only at the capture (throttled, 1 s) leaves out
/// the heights of a running animation. Observes nothing until `start()`
/// and nothing after `stop()`; the frame is kept across a stop (an opt-out
/// and back in with an input focused), checked by `stillShown` at the next start.
final class ReplayKeyboardObserver: ReplayKeyboardSource, @unchecked Sendable {
    struct Names {
        var didShow: Notification.Name
        var willHide: Notification.Name
        var didHide: Notification.Name
        var didChangeFrame: Notification.Name
    }

    private let center: NotificationCenter
    private let names: Names
    private let endFrame: (Notification) -> CGRect?
    private let resolve: (CGRect?) -> ReplayKeyboardState
    private let stillShown: () -> Bool
    private let lock = NSLock()
    private var tokens: [NSObjectProtocol] = []
    private var onChange: (() -> Void)?
    /// The keyboard's end frame as notified (screen coordinates), nil when hidden.
    private var frame: CGRect?

    /// - Parameters:
    ///   - endFrame: the end frame a notification carries.
    ///   - resolve: the state of a stored end frame (nil: hidden) at capture time.
    ///   - stillShown: asked when observing starts again: whether the keyboard
    ///     the last frame was of can still be up (nothing was observed in
    ///     between, so a hide went unseen); false forgets the frame.
    init(
        center: NotificationCenter, names: Names, endFrame: @escaping (Notification) -> CGRect?,
        resolve: @escaping (CGRect?) -> ReplayKeyboardState, stillShown: @escaping () -> Bool = { true }
    ) {
        self.center = center
        self.names = names
        self.endFrame = endFrame
        self.resolve = resolve
        self.stillShown = stillShown
    }

    deinit {
        for token in tokens { center.removeObserver(token) }
    }

    var isObserving: Bool {
        lock.lock()
        defer { lock.unlock() }
        return !tokens.isEmpty
    }

    func start(onChange: @escaping () -> Void) {
        lock.lock()
        defer { lock.unlock() }
        guard tokens.isEmpty else { return }
        self.onChange = onChange
        // Opt-in with an input still focused: the keyboard is up and no
        // notification will say so; the frame kept from before stays.
        if frame != nil, !stillShown() { frame = nil }
        tokens = [
            center.addObserver(forName: names.didShow, object: nil, queue: nil) { [weak self] in self?.update($0) },
            center.addObserver(forName: names.didChangeFrame, object: nil, queue: nil) { [weak self] in self?.update($0) },
            // As it starts to hide: a full snapshot of the next screen taken
            // during the animation must not carry it.
            center.addObserver(forName: names.willHide, object: nil, queue: nil) { [weak self] _ in self?.store(nil) },
            center.addObserver(forName: names.didHide, object: nil, queue: nil) { [weak self] _ in self?.store(nil) }
        ]
    }

    func stop() {
        lock.lock()
        let tokens = self.tokens
        self.tokens = []
        onChange = nil
        lock.unlock()
        for token in tokens { center.removeObserver(token) }
    }

    func current() -> ReplayKeyboardState {
        lock.lock()
        let frame = self.frame
        lock.unlock()
        return resolve(frame)
    }

    private func update(_ note: Notification) {
        store(endFrame(note))
    }

    private func store(_ value: CGRect?) {
        lock.lock()
        frame = value
        let onChange = self.onChange
        lock.unlock()
        onChange?()
    }

    #if os(iOS)
    /// The keyboard of UIKit's notifications, converted at capture time to
    /// the window the capture records (`WireframeSnapshotSource.keyWindow()`),
    /// never to the screen: with several scenes or a window smaller than the
    /// screen, the two differ.
    static func system(center: NotificationCenter = .default) -> ReplayKeyboardObserver {
        ReplayKeyboardObserver(
            center: center,
            names: Names(
                didShow: UIResponder.keyboardDidShowNotification,
                willHide: UIResponder.keyboardWillHideNotification,
                didHide: UIResponder.keyboardDidHideNotification,
                didChangeFrame: UIResponder.keyboardDidChangeFrameNotification),
            endFrame: { ($0.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue },
            resolve: { frame in
                guard let frame, let window = WireframeSnapshotSource.keyWindow() else { return .closed }
                return state(screenFrame: frame, in: window)
            },
            stillShown: {
                guard let window = WireframeSnapshotSource.keyWindow() else { return false }
                return hasFocusedInput(in: window)
            })
    }

    /// True when a view of `view`'s tree that takes keyboard input is first responder.
    static func hasFocusedInput(in view: UIView) -> Bool {
        if view.isFirstResponder, view is UIKeyInput { return true }
        return view.subviews.contains { hasFocusedInput(in: $0) }
    }

    /// The keyboard of `screenFrame` (screen coordinates, as notified) over
    /// `window`: converted from its scene's screen, or from the screen's
    /// coordinates for a window without a scene.
    static func state(screenFrame: CGRect, in window: UIWindow) -> ReplayKeyboardState {
        let inWindow: CGRect
        if let screen = window.windowScene?.screen {
            inWindow = window.convert(screenFrame, from: screen.coordinateSpace)
        } else {
            inWindow = window.convert(screenFrame, from: nil as UIWindow?)
        }
        return ReplayKeyboardState.of(keyboardFrame: inWindow, windowBounds: window.bounds)
    }
    #endif
}

/// What the player was last told about the keyboard, and the events that
/// bring it to a new state. Recorder queue only, next to the window status.
///
/// - Only a change is sent: closed to open (`open: true` with the height),
///   open to closed (`open: false`), and a new height while open as a close
///   then an open at the same timestamp (the player adds a keyboard node per
///   `open: true` and removes it on `open: false`).
/// - A full snapshot rebuilds the player's screen without the keyboard:
///   after one, an open keyboard is sent again.
final class ReplayKeyboardTracker {
    private var sent = ReplayKeyboardState.closed

    /// Nothing sent: the next open keyboard is sent.
    func reset() {
        sent = .closed
    }

    /// The events that follow a capture's snapshot events. `afterFull`: that
    /// capture went out as a full snapshot, so the player shows no keyboard.
    func events(_ current: ReplayKeyboardState, timestamp: Int64, afterFull: Bool) -> [ReplayJSON] {
        if afterFull { sent = .closed }
        let target = current.open ? current : .closed
        guard target != sent else { return [] }
        var events: [ReplayJSON] = []
        if sent.open { events.append(ReplayEvents.keyboardClosed(timestamp: timestamp)) }
        if target.open { events.append(ReplayEvents.keyboardOpened(height: target.height, timestamp: timestamp)) }
        sent = target
        return events
    }
}
