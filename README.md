# Cutroom
A video editor that runs in the browser. Media never leaves the device.

## Run locally
    python3 -m http.server 8000
Then open http://localhost:8000 (opening index.html directly from disk will not work).

## Put it online
Published with GitHub Pages from the main branch: https://sourabhzone.github.io/Render/
Any other static host works too. No build step, no server.

## Browser support
Built for desktop Chrome and Edge; tested in Chromium only. Export needs WebCodecs.

Video reading and writing uses Mediabunny (MPL-2.0, see vendor/).
