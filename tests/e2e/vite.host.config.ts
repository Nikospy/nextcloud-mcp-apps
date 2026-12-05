import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// Builds the e2e test host into one HTML file (tests/e2e/.host/index.html).
export default defineConfig({
  root: "tests/e2e/host",
  plugins: [viteSingleFile()],
  logLevel: "warn",
  build: { outDir: "../.host", emptyOutDir: true },
});
