#!/bin/sh
GCS_AUTH_DIR="/app/.baileys_auth"
LOCAL_AUTH_DIR="/tmp/.baileys_auth"

mkdir -p "$LOCAL_AUTH_DIR"
if [ -d "$GCS_AUTH_DIR" ]; then
    cp -r "$GCS_AUTH_DIR/." "$LOCAL_AUTH_DIR/" 2>/dev/null || true
    echo "[STARTUP] Copied auth state from GCS to local /tmp"
fi

(
    while true; do
        sleep 300
        cp -r "$LOCAL_AUTH_DIR/." "$GCS_AUTH_DIR/" 2>/dev/null || true
        echo "[SYNC] Synced auth state to GCS"
    done
) &

export AUTH_DIR="$LOCAL_AUTH_DIR"
node baileys_extractor.js

cp -r "$LOCAL_AUTH_DIR/." "$GCS_AUTH_DIR/" 2>/dev/null || true
echo "[EXIT] Final sync to GCS complete"
