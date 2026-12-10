package com.sudokautopilot

object SudokuSolver {
    fun solve(input: Array<IntArray>): Array<IntArray>? {
        if (input.size != 9 || input.any { it.size != 9 }) return null
        val board = Array(9) { r -> input[r].clone() }
        if (!validInitial(board)) return null
        return if (backtrack(board)) board else null
    }

    private fun validInitial(b: Array<IntArray>): Boolean {
        for (r in 0..8) for (c in 0..8) {
            val v = b[r][c]
            if (v !in 0..9) return false
            if (v != 0) {
                b[r][c] = 0
                val ok = candidates(b, r, c).contains(v)
                b[r][c] = v
                if (!ok) return false
            }
        }
        return true
    }

    private fun candidates(b: Array<IntArray>, r: Int, c: Int): List<Int> {
        val used = BooleanArray(10)
        for (i in 0..8) {
            if (b[r][i] != 0) used[b[r][i]] = true
            if (b[i][c] != 0) used[b[i][c]] = true
        }
        val br = (r / 3) * 3
        val bc = (c / 3) * 3
        for (rr in br until br + 3) for (cc in bc until bc + 3) {
            val v = b[rr][cc]
            if (v != 0) used[v] = true
        }
        return (1..9).filter { !used[it] }
    }

    private fun backtrack(b: Array<IntArray>): Boolean {
        var bestR = -1
        var bestC = -1
        var best: List<Int>? = null
        loop@ for (r in 0..8) for (c in 0..8) {
            if (b[r][c] == 0) {
                val opts = candidates(b, r, c)
                if (opts.isEmpty()) return false
                if (best == null || opts.size < best!!.size) {
                    best = opts; bestR = r; bestC = c
                    if (opts.size == 1) break@loop
                }
            }
        }
        if (best == null) return true
        for (v in best!!) {
            b[bestR][bestC] = v
            if (backtrack(b)) return true
        }
        b[bestR][bestC] = 0
        return false
    }
}
