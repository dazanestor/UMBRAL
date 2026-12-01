package es.qvadis.app.ui

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Matrix
import android.graphics.RectF
import android.view.GestureDetector
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import androidx.appcompat.widget.AppCompatImageView

/** Imagen que se amplia con dos dedos o doble toque y se arrastra; un toque sin ampliar llama a [onTapClose]. */
@SuppressLint("ViewConstructor")
class ZoomImageView(context: Context, private val onTapClose: () -> Unit) : AppCompatImageView(context) {
    private val m = Matrix()
    private var fit = 1f      // escala que encaja la foto entera
    private var zoom = 1f     // 1 = encajada

    private val pinch = ScaleGestureDetector(context, object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
        override fun onScale(d: ScaleGestureDetector): Boolean { zoomBy(d.scaleFactor, d.focusX, d.focusY); return true }
    })
    private val taps = GestureDetector(context, object : GestureDetector.SimpleOnGestureListener() {
        override fun onDown(e: MotionEvent) = true
        override fun onScroll(e1: MotionEvent?, e2: MotionEvent, dx: Float, dy: Float): Boolean {
            m.postTranslate(-dx, -dy); apply(); return true
        }
        override fun onDoubleTap(e: MotionEvent): Boolean {
            if (zoom > 1.01f) reset() else zoomBy(2.5f, e.x, e.y)
            return true
        }
        override fun onSingleTapConfirmed(e: MotionEvent): Boolean { if (zoom <= 1.01f) onTapClose(); return true }
    })

    init { scaleType = ScaleType.MATRIX }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) { super.onSizeChanged(w, h, oldw, oldh); reset() }

    private fun reset() {
        val d = drawable ?: return
        if (width == 0 || d.intrinsicWidth <= 0 || d.intrinsicHeight <= 0) return
        fit = minOf(width.toFloat() / d.intrinsicWidth, height.toFloat() / d.intrinsicHeight)
        zoom = 1f
        m.setScale(fit, fit); apply()
    }

    private fun zoomBy(factor: Float, x: Float, y: Float) {
        val next = (zoom * factor).coerceIn(1f, 6f)
        m.postScale(next / zoom, next / zoom, x, y)
        zoom = next; apply()
    }

    /** Sin huecos: centrada si cabe, y pegada al borde si es mayor que la pantalla. */
    private fun apply() {
        val d = drawable ?: return
        val r = RectF(0f, 0f, d.intrinsicWidth.toFloat(), d.intrinsicHeight.toFloat()).also { m.mapRect(it) }
        fun fix(start: Float, end: Float, size: Float) = when {
            end - start <= size -> (size - (end - start)) / 2 - start
            start > 0 -> -start
            end < size -> size - end
            else -> 0f
        }
        m.postTranslate(fix(r.left, r.right, width.toFloat()), fix(r.top, r.bottom, height.toFloat()))
        imageMatrix = m
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(e: MotionEvent): Boolean {
        pinch.onTouchEvent(e)
        if (!pinch.isInProgress) taps.onTouchEvent(e)
        return true
    }
}
