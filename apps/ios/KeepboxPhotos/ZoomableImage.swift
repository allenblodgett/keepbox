import SwiftUI
import UIKit

/// A photo you can pinch to zoom, pan while zoomed, and double-tap. Not zoomed,
/// a downward drag is reported to `pull` (the viewer follows it and closes), and
/// horizontal swipes go through to the pager.
struct ZoomableImage: UIViewRepresentable {
    let image: UIImage
    /// For VoiceOver and UI tests: "preview" or "original".
    var detail: String = "preview"
    var pull = DismissPull()
    var onZoomChange: (Bool) -> Void = { _ in }

    func makeUIView(context: Context) -> ZoomScrollView {
        let view = ZoomScrollView()
        view.pull = pull
        view.onZoomChange = onZoomChange
        view.set(image)
        view.imageView.accessibilityValue = detail
        return view
    }

    func updateUIView(_ view: ZoomScrollView, context: Context) {
        view.pull = pull
        view.onZoomChange = onZoomChange
        view.imageView.accessibilityValue = detail
        if view.imageView.image !== image {
            // The same photo in more detail (thumbnail → preview → original): keep the zoom.
            if let current = view.imageView.image, Self.sameShape(current, image) {
                view.sharpen(image)
            } else {
                view.set(image)
            }
        }
    }

    private static func sameShape(_ a: UIImage, _ b: UIImage) -> Bool {
        guard a.size.height > 0, b.size.height > 0 else { return false }
        return abs(a.size.width / a.size.height - b.size.width / b.size.height) < 0.01
    }
}

final class ZoomScrollView: UIScrollView, UIScrollViewDelegate {
    let imageView = UIImageView()
    var pull = DismissPull()
    var onZoomChange: (Bool) -> Void = { _ in }
    private var wasZoomed = false
    private let puller = UIPanGestureRecognizer()

    override init(frame: CGRect) {
        super.init(frame: frame)
        delegate = self
        minimumZoomScale = 1
        maximumZoomScale = 5
        bouncesZoom = true
        showsVerticalScrollIndicator = false
        showsHorizontalScrollIndicator = false
        contentInsetAdjustmentBehavior = .never
        backgroundColor = .clear
        imageView.contentMode = .scaleAspectFit
        imageView.isAccessibilityElement = true
        imageView.accessibilityIdentifier = "viewerImage"
        addSubview(imageView)
        let doubleTap = UITapGestureRecognizer(target: self, action: #selector(doubleTapped(_:)))
        doubleTap.numberOfTapsRequired = 2
        addGestureRecognizer(doubleTap)
        puller.addTarget(self, action: #selector(pulled(_:)))
        addGestureRecognizer(puller)
        // Zoomed in, the pull never starts, so panning is as before.
        panGestureRecognizer.require(toFail: puller)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func set(_ image: UIImage) {
        imageView.image = image
        zoomScale = 1
        updateMaximumZoom()
        setNeedsLayout()
    }

    /// A sharper version of the photo on screen: same place, same zoom.
    func sharpen(_ image: UIImage) {
        UIView.transition(with: imageView, duration: 0.2, options: .transitionCrossDissolve) {
            self.imageView.image = image
        }
        updateMaximumZoom()
    }

    /// Zoom far enough to see every pixel the image has (at least 5×).
    private func updateMaximumZoom() {
        guard let image = imageView.image, bounds.width > 0, bounds.height > 0 else { return }
        let pixels = image.size.width * image.scale
        let fitted = min(bounds.width, bounds.height * image.size.width / image.size.height) * traitCollection.displayScale
        maximumZoomScale = max(5, fitted > 0 ? pixels / fitted * 2 : 5)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard zoomScale == 1, let image = imageView.image, bounds.width > 0 else { return center() }
        // Fit the photo in the screen; zooming scales from there.
        let scale = min(bounds.width / image.size.width, bounds.height / image.size.height)
        imageView.frame = CGRect(origin: .zero, size: CGSize(width: image.size.width * scale, height: image.size.height * scale))
        contentSize = imageView.frame.size
        center()
    }

    /// Keeps a photo smaller than the screen in the middle.
    private func center() {
        let x = max(0, (bounds.width - contentSize.width) / 2)
        let y = max(0, (bounds.height - contentSize.height) / 2)
        contentInset = UIEdgeInsets(top: y, left: x, bottom: y, right: x)
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }

    func scrollViewDidZoom(_ scrollView: UIScrollView) {
        center()
        let zoomed = zoomScale > 1.01
        if zoomed != wasZoomed {
            wasZoomed = zoomed
            onZoomChange(zoomed)
        }
    }

    @objc private func doubleTapped(_ gesture: UITapGestureRecognizer) {
        if zoomScale > 1.01 {
            setZoomScale(1, animated: true)
        } else {
            let point = gesture.location(in: imageView)
            let size = CGSize(width: bounds.width / 2.5, height: bounds.height / 2.5)
            zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height), animated: true)
        }
    }

    /// The pull starts only on a downward, mostly vertical drag at normal size.
    override func gestureRecognizerShouldBegin(_ gesture: UIGestureRecognizer) -> Bool {
        guard gesture === puller else { return super.gestureRecognizerShouldBegin(gesture) }
        guard zoomScale <= minimumZoomScale + 0.01 else { return false }
        let v = puller.velocity(in: self)
        return v.y > 0 && v.y > abs(v.x)
    }

    @objc private func pulled(_ gesture: UIPanGestureRecognizer) {
        let dy = gesture.translation(in: superview).y
        switch gesture.state {
        case .changed:
            pull.changed(dy)
        case .ended:
            // Where a flick would carry it (as SwiftUI's predicted end translation).
            pull.ended(dy, dy + gesture.velocity(in: superview).y * 0.2)
        case .cancelled, .failed:
            pull.ended(0, 0)
        default:
            break
        }
    }
}

/// The drag that closes the viewer: how far down so far; on release, how far it
/// went and how far a flick would have carried it.
struct DismissPull {
    var changed: (CGFloat) -> Void = { _ in }
    var ended: (_ distance: CGFloat, _ predicted: CGFloat) -> Void = { _, _ in }
}
