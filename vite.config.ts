import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// The views ship as one self-contained HTML file: MCP hosts render it in a sandboxed
// iframe with no network access to this server, so every script and style is inlined.
export default defineConfig({
  root: "src/ui",
  plugins: [react(), viteSingleFile()],
  build: {
    outDir: "../../dist/ui",
    emptyOutDir: true,
    rollupOptions: { input: "src/ui/app.html" },
  },
});
