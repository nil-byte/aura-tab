#!/bin/bash

# Exit on error
set -e

# Extract version from manifest.json
VERSION=$(grep '"version"' manifest.json | head -1 | awk -F: '{ print $2 }' | sed 's/[", ]//g')
OUTPUT_FILE="aura-tab-v${VERSION}.zip"

echo "📦 Packaging Aura Tab v${VERSION} (Chrome Web Store)..."

if ! command -v zip &> /dev/null; then
    echo "Error: 'zip' command not found."
    exit 1
fi

rm -f aura-tab-v*.zip

# dist/chrome only contains runtime files (allowlist lives in tools/build.mjs).
node tools/build.mjs --target chrome
(cd dist/chrome && zip -r "../../$OUTPUT_FILE" . -x "*.DS_Store" -x "**/.DS_Store")

echo "✅ Compression complete!"
echo "You can upload $OUTPUT_FILE to the Chrome Web Store."
