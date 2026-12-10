# Sudoku AutoPilot v1.0

Android native Kotlin prototype for offline Sudoku recognition, solving and screen tapping.

## Build
Open this folder in Android Studio or use the repository GitHub Actions workflow.
The workflow builds a debug APK and publishes it as an artifact.

## Device setup
1. Install the APK.
2. Open Sudoku AutoPilot.
3. Enable its Accessibility Service in Android Settings.
4. Open the Sudoku game; the floating panel should appear.
5. Tap SCAN, confirm the detected clue count, then SOLVE.
6. Verify the puzzle/solution before tapping PLAY. STOP halts further taps.

## Calibration and limitations
Initial grid and keypad coordinates are calibrated from the supplied 689x1536 screenshot:
grid x=1.2%, y=20.4%, width=97.8%, height=43.9%; keypad y=85%.
Different screen sizes, ads, insets or game layouts may require recalibration.
OCR is ML Kit text recognition and can misread small digits. This build does not visually verify every cell after entry. Do not use PLAY unless the recognized board and solution have been checked.
Processing is on-device; screenshots are not uploaded by the app.
