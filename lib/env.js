// Load .env (if present) before anything reads process.env. Imported first in server.js.
import { existsSync } from "node:fs";

if (existsSync(".env") && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(".env");
}
