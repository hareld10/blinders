#!/usr/bin/env bash
# Download Kev-0.6B (ONNX, q4, ~375 MB) into .models/ for tests, the bench, the arena and the MCP server.
# Browsers and the extension fetch the model themselves and cache it.
set -euo pipefail
repo="onnx-community/kev-0.6b-ONNX"
dest="$(cd "$(dirname "$0")/.." && pwd)/.models/$repo"
base="https://huggingface.co/$repo/resolve/main"
mkdir -p "$dest/onnx"
for f in config.json tokenizer.json tokenizer_config.json special_tokens_map.json added_tokens.json vocab.json merges.txt README.md; do
  curl -fsSL -o "$dest/$f" "$base/$f"
done
for f in onnx/model_q4.onnx onnx/model_q4.onnx_data; do
  [ -s "$dest/$f" ] || curl -fL --progress-bar -o "$dest/$f" "$base/$f"
done
echo "Kev-0.6B q4 is in $dest"
