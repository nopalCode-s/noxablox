package com.sudokautopilot

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.provider.Settings
import android.graphics.Color
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

class MainActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val pad = (20 * resources.displayMetrics.density).toInt()
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad * 2, pad, pad)
            setBackgroundColor(Color.WHITE)
        }
        root.addView(TextView(this).apply {
            text = "Sudoku AutoPilot"
            textSize = 27f
            setTextColor(Color.rgb(25, 45, 80))
        })
        root.addView(TextView(this).apply {
            text = "Kontrol otomatis Sudoku offline\n\n1. Aktifkan layanan aksesibilitas.\n2. Buka game Sudoku.\n3. Tekan SCAN, periksa hasil, lalu SOLVE.\n4. Periksa solusi sebelum menekan PLAY.\n\nCatatan: koordinat awal mengikuti screenshot game yang dikirim dan mungkin perlu kalibrasi pada perangkat berbeda."
            textSize = 15f
            setTextColor(Color.DKGRAY)
            setPadding(0, pad, 0, pad)
        })
        root.addView(Button(this).apply {
            text = "AKTIFKAN ACCESSIBILITY SERVICE"
            setOnClickListener { startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) }
        }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        setContentView(root)
    }
}
