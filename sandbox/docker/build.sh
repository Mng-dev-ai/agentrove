#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SANDBOX_DIR="$(dirname "$SCRIPT_DIR")"
REPO_ROOT="$(dirname "$SANDBOX_DIR")"

IMAGE_NAME="agentrove-sandbox:latest"

if [ "$#" -gt 0 ]; then
    echo "Unsupported argument: $1" >&2
    echo "This script only builds $IMAGE_NAME locally." >&2
    echo "Publishing to GHCR is done by .github/workflows/build-sandbox.yml." >&2
    exit 2
fi

echo "Building agentrove-sandbox image..."
docker build -t "$IMAGE_NAME" -f "$SCRIPT_DIR/Dockerfile" "$REPO_ROOT"
echo "Done! Image built: $IMAGE_NAME"

echo "Creating docker network (if not exists)..."
docker network create agentrove-sandbox-net 2>/dev/null || true

echo ""
echo "To test the image, run:"
echo "  docker run -it --rm $IMAGE_NAME"
