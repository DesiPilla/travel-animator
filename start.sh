#!/bin/bash
# Serve Travel Animator locally and open it in the browser.
cd "$(dirname "$0")"
PORT="${PORT:-8642}"
if [ ! -f data/places.json ] || [ ! -f textures/earth_0_0.jpg ]; then
  echo "Data not built yet. Run: python3 -m venv setup/.venv && setup/.venv/bin/pip install pillow numpy && setup/.venv/bin/python setup/build_data.py"
  exit 1
fi
URL="http://localhost:$PORT/"
echo "Travel Animator running at $URL  (Ctrl+C to stop)"
( sleep 1; if [ -d "/Applications/Google Chrome.app" ]; then open -a "Google Chrome" "$URL"; else open "$URL"; fi ) &
exec python3 setup/serve.py "$PORT"
