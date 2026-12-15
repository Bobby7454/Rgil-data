import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const loadedEnvFiles: string[] = [];

function loadEnvFileIfPresent(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = dotenv.parse(raw);
    for (const [key, value] of Object.entries(parsed)) {
      const current = process.env[key];
      // Fill when unset OR empty string so blank shell placeholders don't block .env values
      if (current === undefined || current.trim() === '') {
        process.env[key] = value;
      }
    }
    loadedEnvFiles.push(filePath);
  } catch (err) {
    console.warn(`Warning: could not read ${filePath}:`, err instanceof Error ? err.message : String(err));
  }
}

const candidateDirs = Array.from(new Set([process.cwd(), projectRoot]));
for (const dir of candidateDirs) {
  loadEnvFileIfPresent(path.join(dir, '.env.local'));
  loadEnvFileIfPresent(path.join(dir, '.env'));
}

export const ENV_LOAD_INFO = {
  loadedEnvFiles,
  hasEnvTxtMistake:
    loadedEnvFiles.length === 0 &&
    candidateDirs.some((dir) => fs.existsSync(path.join(dir, '.env.txt'))),
  hasGeminiApiKey: Boolean((process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim()),
};
