// Zero-dependency runtime configuration.
// Every knob is an env var so the service can be dropped into any harness host.
const env = process.env;

function bool(value, fallback = false) {
  if (value === undefined || value === '') return fallback;
  return /^(1|true|yes|on)$/i.test(String(value));
}

export const config = {
  host: env.SYMBOLIC_HOST || '127.0.0.1',
  port: Number(env.SYMBOLIC_PORT || 8787),
  apiKey: env.SYMBOLIC_API_KEY || '',
  modelId: env.SYMBOLIC_MODEL_ID || 'symbolic-edit',
  maxBody: Number(env.SYMBOLIC_MAX_BODY || 4 * 1024 * 1024),
  log: bool(env.SYMBOLIC_LOG, true),
  // auto | patch | edit -> how to render file changes into tool calls
  prefer: env.SYMBOLIC_PREFER || 'auto',
  // Some opencode builds require a read of a file before edit/write.
  // When enabled the service emits a read turn first, then the edits.
  preflightRead: bool(env.SYMBOLIC_PREFLIGHT_READ, false),
  defaultPath: env.SYMBOLIC_DEFAULT_PATH || '',
  keepTrailingWs: bool(env.SYMBOLIC_KEEP_TRAILING_WS, false),
  stats: bool(env.SYMBOLIC_STATS, true),
};

export const MODELS = [
  { id: 'symbolic-edit', name: 'Symbolic Edit (tool calls)' },
  { id: 'symbolic-echo', name: 'Symbolic Echo (text only)' },
];
