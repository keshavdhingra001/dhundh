import type { Advisory, FogReport } from '../../shared/src/types.js';

export const T0 = Date.UTC(2026, 11, 20, 1, 30); // 07:00 IST, peak fog hour
export const MURTHAL = { lat: 29.0306, lon: 77.0716 };

export function report(over: Partial<FogReport> = {}): FogReport {
  return {
    carId: 'car-a', ts: T0, pos: { ...MURTHAL }, headingDeg: 350, speedKmh: 40,
    visibilityM: 45, confidence: 0.8, hazards: [], source: 'camera', ...over,
  };
}

export function advisory(over: Partial<Advisory> = {}): Advisory {
  return {
    level: 'danger', safeSpeedKmh: 25, distanceAheadM: 1200, visibilityM: 40, reasonCode: 'FOG_AHEAD_CONFIRMED',
    text: {
      en: 'Confirmed fog in 1.2 kilometres. Visibility 40 metres. Slow to 25.',
      hi: '1.2 किलोमीटर आगे घना कोहरा। दृश्यता 40 मीटर। रफ़्तार 25 करें।',
    },
    ...over,
  };
}

export class Clock {
  constructor(public t = T0) {}
  now = () => this.t;
  advance(ms: number) { this.t += ms; }
}
