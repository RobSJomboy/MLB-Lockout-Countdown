# MLB Lockout Countdown

Silly countdown clock to the MLB lockout (CBA expires 11:59 PM ET Dec 1 2026, so the clock targets 12:00 AM ET Dec 2), with sirens and a spoken warning.

- `index.html` — control window (alarm buttons, clock, position, sound, words, run of show)
- `display.html?room=lockout` — OBS Browser Source, 1920×1080, transparent. Tick "Control audio via OBS".
- `voices.js` — the warning line pre-recorded in four macOS voices so it plays in OBS without text-to-speech.

Control and display talk over the Jomboy relay + BroadcastChannel; the display runs its own clock.
