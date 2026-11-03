#!/bin/bash
# ============================================================
# Aura Tab — Safari Extension Build Script
# ============================================================
# This script:
#   1. Builds the Safari web extension into dist/safari (tools/build.mjs)
#   2. Reads the web extension version from manifest.safari.json
#   3. Syncs it to the Xcode project's MARKETING_VERSION
#   4. Builds the Safari extension using xcodebuild
#   5. Outputs the .app to build/safari/
#
# Usage:
#   ./tools/build_safari.sh              # Release build
#   ./tools/build_safari.sh --debug      # Debug build
#   ./tools/build_safari.sh --no-sync    # Skip version sync
#   ./tools/build_safari.sh --help       # Show help
# ============================================================

set -e

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m' # No Color

# Paths (relative to project root)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
SAFARI_PROJ="$PROJECT_ROOT/safari/AuraTabSafari/Aura Tab/Aura Tab.xcodeproj"
BUILD_DIR="$PROJECT_ROOT/build/safari"
MANIFEST="$PROJECT_ROOT/manifest.safari.json"

# Defaults
CONFIG="Release"
SYNC_VERSION=true
DERIVED_DATA=""

# ---- Parse arguments ----
while [[ $# -gt 0 ]]; do
    case $1 in
        --debug|-d)
            CONFIG="Debug"
            shift
            ;;
        --no-sync)
            SYNC_VERSION=false
            shift
            ;;
        --help|-h)
            echo "Aura Tab — Safari Extension Build Script"
            echo ""
            echo "Usage: ./tools/build_safari.sh [options]"
            echo ""
            echo "Options:"
            echo "  --debug, -d     Build with Debug configuration (default: Release)"
            echo "  --no-sync       Skip syncing version from manifest.safari.json to Xcode project"
            echo "  --help, -h      Show this help message"
            echo ""
            echo "Output: build/safari/Aura Tab.app"
            exit 0
            ;;
        *)
            echo -e "${RED}Unknown option: $1${NC}"
            echo "Use --help for usage information."
            exit 1
            ;;
    esac
done

echo -e "${CYAN}============================================================${NC}"
echo -e "${CYAN}  Aura Tab — Safari Extension Builder${NC}"
echo -e "${CYAN}============================================================${NC}"
echo ""

# ---- Check prerequisites ----
if ! command -v xcodebuild &>/dev/null; then
    echo -e "${RED}Error: xcodebuild not found. Please install Xcode.${NC}"
    exit 1
fi

if [ ! -d "$SAFARI_PROJ" ]; then
    echo -e "${RED}Error: Safari Xcode project not found at:${NC}"
    echo "  $SAFARI_PROJ"
    exit 1
fi

if [ ! -f "$MANIFEST" ]; then
    echo -e "${RED}Error: manifest.safari.json not found at:${NC}"
    echo "  $MANIFEST"
    exit 1
fi

# ---- Build web extension resources ----
if ! command -v node &>/dev/null; then
    echo -e "${RED}Error: node not found. It is required to build dist/safari.${NC}"
    exit 1
fi
node "$PROJECT_ROOT/tools/build.mjs" --target safari

# ---- Read version ----
WEB_VERSION=$(grep '"version"' "$MANIFEST" | head -1 | awk -F: '{ print $2 }' | sed 's/[", ]//g')
echo -e "  Web extension version: ${GREEN}v${WEB_VERSION}${NC}"

PBXPROJ_PATH="$SAFARI_PROJ/project.pbxproj"
PBXPROJ_BACKUP=""
BUILD_EXIT_CODE=0

# ---- Sync version to Xcode project ----
if [ "$SYNC_VERSION" = true ]; then
    echo -e "  ${YELLOW}Syncing version to Xcode project...${NC}"
    PBXPROJ_BACKUP=$(mktemp)
    cp "$PBXPROJ_PATH" "$PBXPROJ_BACKUP"

    # Read current Xcode versions for info
    CURRENT_MARKETING=$(grep -m1 'MARKETING_VERSION' "$PBXPROJ_PATH" | sed 's/.*MARKETING_VERSION = \([^;]*\);/\1/' | tr -d ' ')
    CURRENT_BUILD=$(grep -m1 'CURRENT_PROJECT_VERSION' "$PBXPROJ_PATH" | sed 's/.*CURRENT_PROJECT_VERSION = \([^;]*\);/\1/' | tr -d ' ')

    echo -e "    Xcode MARKETING_VERSION: ${CURRENT_MARKETING} → ${WEB_VERSION}"
    echo -e "    Xcode CURRENT_PROJECT_VERSION: ${CURRENT_BUILD} (auto-incremented)"

    # Update MARKETING_VERSION in all build configurations
    sed -i '' "s/MARKETING_VERSION = [0-9.]*;/MARKETING_VERSION = ${WEB_VERSION};/g" \
        "$PBXPROJ_PATH"

    # Increment CURRENT_PROJECT_VERSION (build number)
    NEW_BUILD=$((CURRENT_BUILD + 1))
    sed -i '' "s/CURRENT_PROJECT_VERSION = ${CURRENT_BUILD};/CURRENT_PROJECT_VERSION = ${NEW_BUILD};/g" \
        "$PBXPROJ_PATH"

    echo -e "    ${GREEN}✓ Version synced${NC}"
else
    echo -e "  ${YELLOW}Skipping version sync (--no-sync)${NC}"
fi

echo ""

# ---- Build ----
echo -e "  ${CYAN}Building Safari extension (${CONFIG})...${NC}"
echo ""

BUILD_LOG=$(mktemp)
KEEP_BUILD_LOG=false
cleanup() {
    if [ -n "$PBXPROJ_BACKUP" ] && [ -f "$PBXPROJ_BACKUP" ]; then
        if [ "$BUILD_EXIT_CODE" -ne 0 ]; then
            cp "$PBXPROJ_BACKUP" "$PBXPROJ_PATH"
        fi
        rm -f "$PBXPROJ_BACKUP"
    fi

    if [ "$KEEP_BUILD_LOG" != true ]; then
        rm -f "$BUILD_LOG"
    fi
}
trap cleanup EXIT

# ---- Noise patterns to filter ----
NOISE_PATTERNS=(
    'AFPreferences.*_languageCodeWithFallback'
    'GenerativeModelsAvailability.*Invalid language code'
    'AFIsDeviceGreymatterEligible.*Missing entitlements'
    'Unable to create bundle at URL.*null'
)
NOISE_FILTER=$(IFS='|'; echo "${NOISE_PATTERNS[*]}")

# Run xcodebuild with real-time filtered output
set -o pipefail
set +e
xcodebuild \
    -project "$SAFARI_PROJ" \
    -scheme "Aura Tab" \
    -configuration "$CONFIG" \
    -derivedDataPath "$BUILD_DIR/.derivedData" \
    CONFIGURATION_BUILD_DIR="$BUILD_DIR" \
    build \
    2>&1 | tee "$BUILD_LOG" | grep -v -E "$NOISE_FILTER"

BUILD_EXIT_CODE=${PIPESTATUS[0]}
set -e
set +o pipefail

# ---- Check result ----
if [ "$BUILD_EXIT_CODE" -ne 0 ]; then
    KEEP_BUILD_LOG=true
    echo ""
    echo -e "${RED}============================================================${NC}"
    echo -e "${RED}  BUILD FAILED${NC}"
    echo -e "${RED}============================================================${NC}"
    echo ""
    echo -e "${YELLOW}Tip: full unfiltered log available for debugging at $BUILD_LOG${NC}"
    exit 1
fi

echo ""
echo -e "${GREEN}============================================================${NC}"
echo -e "${GREEN}  BUILD SUCCEEDED${NC}"
echo -e "${GREEN}============================================================${NC}"
echo ""

# ---- Find and report output ----
APP_PATH="$BUILD_DIR/Aura Tab.app"
EXT_PATH="$APP_PATH/Contents/PlugIns/Aura Tab Extension.appex"

if [ -d "$APP_PATH" ]; then
    echo -e "  App:        ${CYAN}$APP_PATH${NC}"
    if [ -d "$EXT_PATH" ]; then
        echo -e "  Extension:  ${CYAN}$EXT_PATH${NC}"
    fi
    echo ""
    echo -e "  ${GREEN}✓ Ready to run or distribute${NC}"
else
    # Sometimes xcodebuild puts it elsewhere; search for it
    FOUND_APP=$(find "$BUILD_DIR" -name "Aura Tab.app" -maxdepth 4 2>/dev/null | head -1)
    if [ -n "$FOUND_APP" ]; then
        echo -e "  App:        ${CYAN}$FOUND_APP${NC}"
        echo ""
        echo -e "  ${GREEN}✓ Ready to run or distribute${NC}"
    else
        echo -e "  ${YELLOW}⚠ Could not locate built .app automatically.${NC}"
        echo -e "  Check the build output above or search in: $BUILD_DIR"
    fi
fi
echo ""
echo -e "${CYAN}Tip: Open directly with 'open \"$BUILD_DIR/Aura Tab.app\"'${NC}"
