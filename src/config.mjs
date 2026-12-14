import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Parse a .env formatted string into key-value pairs without overriding
 * variables already present in process.env.
 */
export function parseEnvFile(content) {
  const result = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

/**
 * Load configuration from optional .env file and process.env.
 */
export function loadConfig(cwd = process.cwd(), env = process.env) {
  const envPath = path.join(cwd, '.env');
  let fileValues = {};
  try {
    if (cwd && fs.existsSync(envPath)) {
      fileValues = parseEnvFile(fs.readFileSync(envPath, 'utf8'));
    }
  } catch {
    fileValues = {};
  }

  const get = (key, fallback = '') => {
    const val = env[key] ?? fileValues[key];
    return val !== undefined && val !== '' ? val : fallback;
  };

  const port = Number.parseInt(get('PORT', '3000'), 10);

  return {
    railwayProvider: get('RAILWAY_PROVIDER', 'auto').toLowerCase(),
    irctcDevApiKey: get('IRCTC_DEV_API_KEY'),
    irctcDevBaseUrl: get('IRCTC_DEV_BASE_URL', 'https://api.irctc.dev'),
    rapidApiKey: get('RAPIDAPI_KEY'),
    rapidApiHost: get('RAPIDAPI_HOST', 'irctc1.p.rapidapi.com'),
    groqApiKey: get('GROQ_API_KEY'),
    groqModel: get('GROQ_MODEL', 'openai/gpt-oss-20b'),
    gmailUser: get('GMAIL_USER'),
    gmailAppPassword: get('GMAIL_APP_PASSWORD'),
    emailTo: get('EMAIL_TO'),
    mockMode: get('MOCK_MODE', 'auto').toLowerCase(),
    supabaseUrl: get('SUPABASE_URL').replace(/\/$/, ''),
    supabaseAnonKey: get('SUPABASE_ANON_KEY'),
    port: Number.isFinite(port) && port > 0 ? port : 3000,
    outboxDir: path.join(
      env.VERCEL || env.NETLIFY || env.AWS_LAMBDA_FUNCTION_NAME
        ? path.join(os.tmpdir(), 'railpulse')
        : cwd,
      'outbox'
    ),
  };
}
