import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { defineConfig } from "vite";

const api = process.env.FORETELL_API ?? "http://127.0.0.1:8686";

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "dist",
    assetsDir: "_app", // public/landing holds the static landing page's own assets
    rollupOptions: { input: { index: resolve(__dirname, "index.html"), app: resolve(__dirname, "app.html") } },
  },
  server: { proxy: { "/v1": api } },
});
