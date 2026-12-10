# Sudoku Solver v2.0

A lightweight, offline Sudoku solver for Android.

## What changed
- Removed ML Kit OCR and the Accessibility Service.
- No screen capture, overlay, network, or special permissions.
- Uses a fast backtracking solver with minimum-remaining-values selection.
- Enter the puzzle into the 9x9 grid and tap SOLVE to fill the missing cells.

## Use
1. Open Sudoku Solver.
2. Enter the visible Sudoku clues into matching cells; leave empty cells blank.
3. Tap SOLVE.
4. Copy the completed values into the Sudoku game.

The app works offline and does not request Accessibility permission. It does not automatically read or tap another app.
