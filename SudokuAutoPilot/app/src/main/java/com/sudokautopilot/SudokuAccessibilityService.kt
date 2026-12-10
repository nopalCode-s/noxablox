package com.sudokautopilot

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Bitmap
import android.graphics.Path
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityWindowInfo
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import android.graphics.Color
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import java.util.concurrent.Executor
import kotlin.math.roundToInt

class SudokuAccessibilityService : AccessibilityService() {
    private val main = Handler(Looper.getMainLooper())
    private var panel: LinearLayout? = null
    private var status: TextView? = null
    private var solution: Array<IntArray>? = null
    private var original: Array<IntArray>? = null
    private var playList: MutableList<Triple<Int, Int, Int>> = mutableListOf()
    private var playIndex = 0
    @Volatile private var stopped = false

    // Initial calibration based on the supplied 689x1536 game screenshot.
    private val gridLeft = 0.012f
    private val gridTop = 0.204f
    private val gridWidth = 0.978f
    private val gridHeight = 0.439f
    private val keypadY = 0.850f
    private val keypadX = floatArrayOf(0.061f, 0.171f, 0.282f, 0.393f, 0.504f, 0.615f, 0.726f, 0.837f, 0.948f)

    override fun onServiceConnected() {
        super.onServiceConnected()
        showPanel()
    }
    override fun onAccessibilityEvent(event: AccessibilityEvent?) {}
    override fun onInterrupt() { stopPlay() }

    private fun showPanel() {
        if (panel != null) return
        val wm = getSystemService(WINDOW_SERVICE) as WindowManager
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(10, 8, 10, 8)
            setBackgroundColor(Color.argb(238, 20, 35, 60))
        }
        box.addView(TextView(this).apply {
            text = "SUDOKU AUTOPILOT"
            textSize = 12f; setTextColor(Color.WHITE); gravity = Gravity.CENTER
        })
        status = TextView(this).apply {
            text = "Siap"; textSize = 11f; setTextColor(Color.WHITE); gravity = Gravity.CENTER
        }
        box.addView(status)
        fun action(label: String, fn: () -> Unit) {
            box.addView(Button(this).apply { text = label; textSize = 11f; setOnClickListener { fn() } })
        }
        action("1. SCAN") { scanBoard() }
        action("2. SOLVE") { solveBoard() }
        action("3. PLAY") { startPlay() }
        action("STOP") { stopPlay(); setStatus("Dihentikan") }
        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            android.graphics.PixelFormat.TRANSLUCENT
        ).apply { gravity = Gravity.TOP or Gravity.END; x = 12; y = 180 }
        panel = box
        wm.addView(box, params)
    }

    private fun setStatus(value: String) { main.post { status?.text = value } }

    private fun scanBoard() {
        if (Build.VERSION.SDK_INT < 30) { setStatus("Butuh Android 11+"); return }
        setStatus("Mengambil screenshot…")
        val callback = object : TakeScreenshotCallback {
            override fun onSuccess(result: ScreenshotResult) {
                val hardware = result.hardwareBuffer
                val bmp = Bitmap.wrapHardwareBuffer(hardware, result.colorSpace)
                hardware.close()
                if (bmp == null) { setStatus("Screenshot gagal"); return }
                val copy = bmp.copy(Bitmap.Config.ARGB_8888, false)
                bmp.recycle()
                recognize(copy)
            }
            override fun onFailure(errorCode: Int) { setStatus("Screenshot gagal: $errorCode") }
        }
        val activeGameWindow = windows.firstOrNull {
            it.isActive && it.type == AccessibilityWindowInfo.TYPE_APPLICATION
        }
        if (Build.VERSION.SDK_INT >= 34 && activeGameWindow != null) {
            takeScreenshotOfWindow(activeGameWindow.id, Executor { it.run() }, callback)
        } else {
            takeScreenshot(android.view.Display.DEFAULT_DISPLAY, Executor { it.run() }, callback)
        }
    }

    private fun recognize(screen: Bitmap) {
        val w = screen.width; val h = screen.height
        val left = (gridLeft * w).roundToInt().coerceIn(0, w - 1)
        val top = (gridTop * h).roundToInt().coerceIn(0, h - 1)
        val right = ((gridLeft + gridWidth) * w).roundToInt().coerceIn(left + 1, w)
        val bottom = ((gridTop + gridHeight) * h).roundToInt().coerceIn(top + 1, h)
        val crop = Bitmap.createBitmap(screen, left, top, right - left, bottom - top)
        screen.recycle()
        setStatus("Membaca angka…")
        val recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)
        recognizer.process(InputImage.fromBitmap(crop, 0))
            .addOnSuccessListener { text ->
                val board = Array(9) { IntArray(9) }
                for (block in text.textBlocks) for (line in block.lines) for (element in line.elements) {
                    val value = element.text.trim().toIntOrNull() ?: continue
                    if (value !in 1..9) continue
                    val rect = element.boundingBox ?: continue
                    val c = (rect.exactCenterX() / crop.width * 9).toInt().coerceIn(0, 8)
                    val r = (rect.exactCenterY() / crop.height * 9).toInt().coerceIn(0, 8)
                    if (board[r][c] == 0) board[r][c] = value
                }
                original = board; solution = null
                val count = board.sumOf { row -> row.count { it != 0 } }
                setStatus("Terbaca $count/81 angka. Periksa sebelum SOLVE.")
                crop.recycle(); recognizer.close()
            }
            .addOnFailureListener {
                setStatus("OCR gagal: periksa posisi grid")
                crop.recycle(); recognizer.close()
            }
    }

    private fun solveBoard() {
        val input = original
        if (input == null) { setStatus("SCAN dahulu"); return }
        setStatus("Menghitung solusi…")
        Thread {
            val solved = SudokuSolver.solve(input)
            main.post {
                if (solved == null) {
                    solution = null; setStatus("Puzzle tidak valid / OCR perlu diperiksa")
                } else {
                    solution = solved
                    val blanks = input.sumOf { row -> row.count { it == 0 } }
                    setStatus("Solusi ditemukan • $blanks sel kosong • siap PLAY")
                }
            }
        }.start()
    }

    private fun startPlay() {
        val solved = solution; val input = original
        if (solved == null || input == null) { setStatus("SCAN dan SOLVE dahulu"); return }
        stopPlay()
        playList = mutableListOf()
        for (r in 0..8) for (c in 0..8) if (input[r][c] == 0) playList.add(Triple(r, c, solved[r][c]))
        playIndex = 0; stopped = false
        setStatus("Mengisi 0/${playList.size}")
        playNext()
    }

    private fun playNext() {
        if (stopped) return
        if (playIndex >= playList.size) { setStatus("Selesai • ${playList.size} sel diinput"); return }
        val (r, c, value) = playList[playIndex]
        val dm = resources.displayMetrics
        val sx = dm.widthPixels.toFloat(); val sy = dm.heightPixels.toFloat()
        val cellX = (gridLeft + (c + 0.5f) * gridWidth / 9f) * sx
        val cellY = (gridTop + (r + 0.5f) * gridHeight / 9f) * sy
        val numberX = keypadX[value - 1] * sx; val numberY = keypadY * sy
        tap(cellX, cellY) {
            if (stopped) return@tap
            main.postDelayed({
                if (stopped) return@postDelayed
                tap(numberX, numberY) {
                    if (stopped) return@tap
                    playIndex++
                    setStatus("Mengisi $playIndex/${playList.size}")
                    main.postDelayed({ playNext() }, 65)
                }
            }, 65)
        }
    }

    private fun tap(x: Float, y: Float, done: () -> Unit) {
        val path = Path().apply { moveTo(x, y) }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0, 35)).build()
        val accepted = dispatchGesture(gesture, object : GestureResultCallback() {
            override fun onCompleted(gestureDescription: GestureDescription?) { done() }
            override fun onCancelled(gestureDescription: GestureDescription?) {
                if (!stopped) setStatus("Input dibatalkan; STOP lalu scan ulang")
            }
        }, main)
        if (!accepted) setStatus("Ketukan gagal dikirim")
    }

    private fun stopPlay() { stopped = true; playIndex = 0 }
    override fun onDestroy() {
        stopPlay()
        panel?.let { (getSystemService(WINDOW_SERVICE) as WindowManager).removeView(it) }
        panel = null
        super.onDestroy()
    }
}
