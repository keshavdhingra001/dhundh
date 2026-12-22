import { describe, expect, it } from 'vitest';
import * as engine from '../src/index.js';

describe('shared/src/index.ts', () => {
  it('re-exports the SPEC surface', () => {
    for (const name of ['estimateVisibility', 'smoothVisibility', 'detectTailLights', 'stoppingDistanceM', 'safeSpeedKmh', 'advise',
      'geohashEncode', 'geohashDecode', 'haversineM', 'projectOnRoute', 'pointAlongRoute', 'routeLengthM', 'applyReport', 'FogField',
      'NH44_DELHI_PANIPAT', 'syntheticFogFrame', 'FRESH_MS', 'CONFIRM_REPORTERS', 'CONFIRM_MAX_VIS_M', 'CLEAR_VIS_M', 'EXPIRE_MS']) {
      expect(engine).toHaveProperty(name);
    }
  });
  it('uses no Node or DOM APIs at runtime (pure TS)', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const dir = path.join(import.meta.dirname, '../src');
    for (const f of fs.readdirSync(dir)) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      expect(src, f).not.toMatch(/from ['"]node:|require\(|\bdocument\.|\bwindow\.|\bprocess\./);
    }
  });
});
