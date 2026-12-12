/** The extension manifest, written to build/manifest.json by build.ts. */
export function manifest(version: string) {
  return {
    manifest_version: 3,
    name: "Blinders",
    version,
    description:
      "Hides untrusted page content (reviews, comments, ads, emails) from AI agents. Agents see placeholders and ask typed questions, answered by a small local model.",
    minimum_chrome_version: "116",
    permissions: ["offscreen", "sidePanel", "storage", "unlimitedStorage", "scripting", "tabs"],
    host_permissions: ["<all_urls>"],
    background: { service_worker: "background.js", type: "module" },
    content_scripts: [
      {
        matches: ["http://*/*", "https://*/*", "file:///*"],
        js: ["content.js"],
        run_at: "document_idle",
        all_frames: false,
      },
    ],
    side_panel: { default_path: "sidepanel.html" },
    action: { default_title: "Blinders: open the side panel" },
    externally_connectable: { matches: ["http://localhost/*", "http://127.0.0.1/*"] },
    // 'wasm-unsafe-eval' lets onnxruntime compile its bundled WebAssembly. No remote code.
    content_security_policy: { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" },
    // Cross-origin isolation enables SharedArrayBuffer, so onnxruntime can use several wasm threads.
    cross_origin_embedder_policy: { value: "require-corp" },
    cross_origin_opener_policy: { value: "same-origin" },
  };
}
