// Wiring from environment variables. Mode is 'aws' only when both AWS_REGION and DHUNDH_TABLE are set;
// otherwise everything runs in memory with no AWS calls at all.
import { createBedrockLlm, DEFAULT_MODEL_ID, type LlmClient } from './describe.js';
import { CachedTts, createPollyTts, type TtsClient } from './speak.js';
import { DynamoStore, MemoryStore, type FogStore } from './store.js';
import { parseBBox, type BBox } from './validate.js';
import type { CoreConfig } from './core.js';

export interface Wiring {
  config: CoreConfig;
  store: FogStore;
  llm: LlmClient | null;
  tts: TtsClient | null;
  bbox: BBox;
}

export function detectMode(env: NodeJS.ProcessEnv = process.env): 'local' | 'aws' {
  return env.AWS_REGION && env.DHUNDH_TABLE ? 'aws' : 'local';
}

/** Amazon Location Maps v2 style descriptor (dark, India political view) for the browser map. */
export function mapStyleUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.MAP_STYLE_URL) return env.MAP_STYLE_URL;
  const key = env.MAP_API_KEY;
  const region = env.AWS_REGION;
  if (!key || !region) return undefined;
  const style = env.MAP_STYLE || 'Standard';
  return `https://maps.geo.${region}.amazonaws.com/v2/styles/${encodeURIComponent(style)}/descriptor?color-scheme=Dark&political-view=IND&key=${encodeURIComponent(key)}`;
}

export function wireFromEnv(env: NodeJS.ProcessEnv = process.env): Wiring {
  const mode = detectMode(env);
  const bbox = parseBBox(env.DHUNDH_BBOX);
  if (mode === 'local') {
    // Optional: DHUNDH_BEDROCK=1 with AWS credentials lets a developer try Nova locally.
    const llm = env.DHUNDH_BEDROCK === '1' && env.AWS_REGION ? createBedrockLlm({ region: env.AWS_REGION, modelId: env.BEDROCK_MODEL_ID }) : null;
    const style = mapStyleUrl(env);
    const config: CoreConfig = {
      mode,
      ...(env.DHUNDH_PLATFORM ? { platform: env.DHUNDH_PLATFORM } : {}),
      ...(env.DHUNDH_REGION ? { region: env.DHUNDH_REGION } : {}),
      ...(style ? { mapStyleUrl: style } : {}),
    };
    return { config, store: new MemoryStore(), llm, tts: null, bbox };
  }
  const region = env.AWS_REGION!;
  return {
    config: { mode, region, mapStyleUrl: mapStyleUrl(env) },
    store: new DynamoStore({ tableName: env.DHUNDH_TABLE!, region }),
    llm: env.DHUNDH_DISABLE_LLM === '1' ? null : createBedrockLlm({ region, modelId: env.BEDROCK_MODEL_ID || DEFAULT_MODEL_ID }),
    tts: env.DHUNDH_DISABLE_TTS === '1' ? null : new CachedTts(createPollyTts({ region })),
    bbox,
  };
}

export const jsonLog = (e: Record<string, unknown>) => console.log(JSON.stringify({ t: new Date().toISOString(), ...e }));
