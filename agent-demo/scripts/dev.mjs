// Starts the demo UI on the one address the backend allows (http://localhost:5173).
// If the demo is already running there, say so instead of failing, and never
// move to another port: the backend rejects any other origin.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PORT = 5173;
const ADDRESS = `http://localhost:${PORT}/`;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function demoAlreadyRunning() {
  try {
    const response = await fetch(ADDRESS, { signal: AbortSignal.timeout(1500) });
    const html = await response.text();
    return html.includes("Salesforce Inspector AI");
  } catch {
    return false;
  }
}

if (await demoAlreadyRunning()) {
  console.log(`\n  The demo UI is already running at ${ADDRESS}`);
  console.log("  Open that address in your browser. To restart it, stop the other \"npm run dev\" first.\n");
  process.exit(0);
}

const vite = path.join(root, "node_modules", "vite", "bin", "vite.js");
const child = spawn(
  process.execPath,
  [vite, "--configLoader", "runner", "--host", "localhost", "--port", String(PORT), "--strictPort", ...process.argv.slice(2)],
  { cwd: root, stdio: "inherit" },
);
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code, signal) => {
  if (code && code !== 0) {
    console.error(
      `\n  The dev server stopped (exit ${code}). If Vite reported that port ${PORT} is in use, `
        + "another program holds it: close that program, then run \"npm run dev\" again.\n",
    );
  }
  process.exit(code ?? (signal ? 1 : 0));
});
