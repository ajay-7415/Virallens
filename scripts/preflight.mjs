// Runs before `npm run dev` / `npm start`: fail fast with a fix, not a stack trace.
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const problems = [];

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 16)) {
  problems.push(`Node ${process.versions.node} is too old. Install Node 22.16+ (built-in SQLite with full-text search is required).`);
}

const envFile = path.join(root, ".env");
const env = fs.existsSync(envFile) ? fs.readFileSync(envFile, "utf8") : "";
const key = process.env.GEMINI_API_KEY || /^\s*GEMINI_API_KEY\s*=\s*(\S+)/m.exec(env)?.[1];
if (!key) {
  problems.push(
    fs.existsSync(envFile)
      ? "GEMINI_API_KEY is empty in .env. Get a key at https://aistudio.google.com/apikey and set it."
      : "No .env file. Run:  cp .env.example .env   then set GEMINI_API_KEY (https://aistudio.google.com/apikey).",
  );
}

if (!fs.existsSync(path.join(root, "node_modules"))) problems.push("Dependencies missing. Run:  npm install");

if (problems.length) {
  console.error("\nDocLens can't start yet:\n" + problems.map((p) => "  • " + p).join("\n") + "\n");
  process.exit(1);
}
console.log("Preflight OK. Starting API on :4000 and web on :3000 → open http://localhost:3000");
