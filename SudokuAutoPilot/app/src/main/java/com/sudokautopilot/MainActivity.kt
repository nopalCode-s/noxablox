package com.sudokautopilot

import android.app.Activity
import android.graphics.Color
import android.os.Bundle
import android.text.InputFilter
import android.text.InputType
import android.view.Gravity
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.GridLayout
import android.widget.LinearLayout
import android.widget.TextView

class MainActivity : Activity() {
    private val cells = Array(9) { arrayOfNulls<EditText>(9) }
    private lateinit var status: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val d = resources.displayMetrics.density
        fun dp(v: Int) = (v * d).toInt()

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(dp(12), dp(18), dp(12), dp(12))
            setBackgroundColor(Color.rgb(247, 249, 252))
        }
        root.addView(TextView(this).apply {
            text = "Sudoku Solver"
            textSize = 25f
            setTextColor(Color.rgb(25, 45, 80))
            gravity = Gravity.CENTER
        })
        root.addView(TextView(this).apply {
            text = "Masukkan angka puzzle, kosongkan sel yang belum diketahui, lalu tekan SOLVE."
            textSize = 14f
            setTextColor(Color.DKGRAY)
            gravity = Gravity.CENTER
            setPadding(0, dp(8), 0, dp(12))
        })

        val grid = GridLayout(this).apply {
            rowCount = 9
            columnCount = 9
            useDefaultMargins = false
        }
        for (r in 0..8) for (c in 0..8) {
            val field = EditText(this).apply {
                inputType = InputType.TYPE_CLASS_NUMBER
                filters = arrayOf(InputFilter.LengthFilter(1), InputFilter { source, _, _, _, _, _ ->
                    if (source.isEmpty() || source.toString() in "123456789") source else ""
                })
                textSize = 18f
                gravity = Gravity.CENTER
                setSingleLine(true)
                setPadding(0, 0, 0, 0)
                setTextColor(Color.rgb(25, 45, 80))
                setBackgroundColor(if ((r / 3 + c / 3) % 2 == 0) Color.WHITE else Color.rgb(235, 241, 249))
                hint = "·"
            }
            cells[r][c] = field
            val params = GridLayout.LayoutParams(
                GridLayout.spec(r, 1, 1f),
                GridLayout.spec(c, 1, 1f)
            ).apply {
                width = 0
                height = dp(39)
                setMargins(dp(if (c % 3 == 0) 2 else 1), dp(if (r % 3 == 0) 2 else 1), dp(1), dp(1))
            }
            grid.addView(field, params)
        }
        root.addView(grid, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))

        status = TextView(this).apply {
            text = "Siap"
            textSize = 14f
            setTextColor(Color.DKGRAY)
            gravity = Gravity.CENTER
            setPadding(0, dp(12), 0, dp(8))
        }
        root.addView(status)

        val actions = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        actions.addView(Button(this).apply {
            text = "SOLVE"
            setOnClickListener { solvePuzzle() }
        }, LinearLayout.LayoutParams(0, dp(50), 1f))
        actions.addView(Button(this).apply {
            text = "CLEAR"
            setOnClickListener { clearBoard() }
        }, LinearLayout.LayoutParams(0, dp(50), 1f))
        root.addView(actions)
        setContentView(root)
    }

    private fun solvePuzzle() {
        val board = Array(9) { r -> IntArray(9) { c -> cells[r][c]?.text?.toString()?.toIntOrNull() ?: 0 } }
        val result = SudokuSolver.solve(board)
        if (result == null) {
            status.text = "Tidak ada solusi. Periksa angka yang dimasukkan."
            return
        }
        for (r in 0..8) for (c in 0..8) {
            val field = cells[r][c]!!
            if (board[r][c] == 0) {
                field.setText(result[r][c].toString())
                field.setTextColor(Color.rgb(20, 130, 75))
            } else {
                field.setTextColor(Color.rgb(25, 45, 80))
            }
        }
        status.text = "Selesai — solusi ditemukan."
    }

    private fun clearBoard() {
        for (r in 0..8) for (c in 0..8) {
            cells[r][c]?.text?.clear()
            cells[r][c]?.setTextColor(Color.rgb(25, 45, 80))
        }
        status.text = "Papan dibersihkan."
    }
}
