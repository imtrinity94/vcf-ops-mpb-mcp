// Reads connection and behaviour settings from environment variables.

function bool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
}

function int(value, fallback) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function loadConfig(env = process.env) {
  const rawHost = (env.VCFOPS_HOST || '').trim();
  const host = rawHost.replace(/^https?:\/\//i, '').replace(/\/+$/, '').replace(/\/suite-api$/i, '');

  return {
    host,
    username: env.VCFOPS_USER || env.VCFOPS_USERNAME || '',
    password: env.VCFOPS_PASSWORD || '',
    authSource: env.VCFOPS_AUTH_SOURCE || '',
    // Lab appliances usually run self-signed certificates.
    insecureTls: bool(env.VCFOPS_INSECURE_TLS, false),
    caFile: env.VCFOPS_CA_FILE || '',
    // When true, every tool that changes VCF Operations is left out of the tool list.
    readOnly: bool(env.MPB_READ_ONLY, false),
    // Where design exports are written and relative import paths are resolved.
    designsDir: env.MPB_DESIGNS_DIR || './mpb-designs',
    requestTimeoutMs: int(env.VCFOPS_TIMEOUT_MS, 120000),
    maxOutputChars: int(env.MPB_MAX_OUTPUT_CHARS, 60000),
  };
}

export function missingConfig(config) {
  const missing = [];
  if (!config.host) missing.push('VCFOPS_HOST');
  if (!config.username) missing.push('VCFOPS_USER');
  if (!config.password) missing.push('VCFOPS_PASSWORD');
  return missing;
}
