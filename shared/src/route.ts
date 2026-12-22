// NH-44 (old NH-1, Grand Trunk Road) corridor, Delhi (Singhu border) → Panipat.
// POINTS ARE APPROXIMATE: hand-placed along the highway alignment from public maps,
// good to a few hundred metres — fine for a fog map at geohash-6 resolution, NOT for navigation.
import type { LatLon } from './types.js';

export interface RouteLandmark { name: string; nameHi: string; pos: LatLon }

/** South → north. ~65 km. */
export const NH44_DELHI_PANIPAT: LatLon[] = [
  { lat: 28.8000, lon: 77.1100 }, // Singhu border (Delhi–Haryana)
  { lat: 28.8160, lon: 77.1130 },
  { lat: 28.8330, lon: 77.1150 },
  { lat: 28.8500, lon: 77.1170 },
  { lat: 28.8660, lon: 77.1180 }, // Kundli
  { lat: 28.8820, lon: 77.1170 },
  { lat: 28.8980, lon: 77.1140 },
  { lat: 28.9130, lon: 77.1090 },
  { lat: 28.9280, lon: 77.1040 }, // Rai
  { lat: 28.9430, lon: 77.0980 },
  { lat: 28.9580, lon: 77.0910 },
  { lat: 28.9720, lon: 77.0850 }, // Bahalgarh (Sonipat turn-off)
  { lat: 28.9870, lon: 77.0790 },
  { lat: 29.0020, lon: 77.0730 },
  { lat: 29.0170, lon: 77.0670 },
  { lat: 29.0310, lon: 77.0620 }, // Murthal (dhaba strip)
  { lat: 29.0460, lon: 77.0570 },
  { lat: 29.0610, lon: 77.0510 },
  { lat: 29.0760, lon: 77.0450 },
  { lat: 29.0910, lon: 77.0390 },
  { lat: 29.1060, lon: 77.0330 },
  { lat: 29.1210, lon: 77.0280 },
  { lat: 29.1340, lon: 77.0240 }, // Ganaur
  { lat: 29.1490, lon: 77.0200 },
  { lat: 29.1640, lon: 77.0160 },
  { lat: 29.1790, lon: 77.0130 },
  { lat: 29.1940, lon: 77.0100 },
  { lat: 29.2090, lon: 77.0080 },
  { lat: 29.2240, lon: 77.0060 },
  { lat: 29.2370, lon: 77.0040 }, // Samalkha
  { lat: 29.2520, lon: 77.0000 },
  { lat: 29.2680, lon: 76.9950 },
  { lat: 29.2840, lon: 76.9900 },
  { lat: 29.3000, lon: 76.9860 },
  { lat: 29.3160, lon: 76.9820 },
  { lat: 29.3320, lon: 76.9790 },
  { lat: 29.3480, lon: 76.9760 },
  { lat: 29.3640, lon: 76.9730 },
  { lat: 29.3780, lon: 76.9710 },
  { lat: 29.3900, lon: 76.9700 }, // Panipat
];

export const NH44_LANDMARKS: RouteLandmark[] = [
  { name: 'Singhu border', nameHi: 'सिंघु बॉर्डर', pos: NH44_DELHI_PANIPAT[0] },
  { name: 'Kundli', nameHi: 'कुंडली', pos: NH44_DELHI_PANIPAT[4] },
  { name: 'Rai', nameHi: 'राई', pos: NH44_DELHI_PANIPAT[8] },
  { name: 'Bahalgarh', nameHi: 'बहालगढ़', pos: NH44_DELHI_PANIPAT[11] },
  { name: 'Murthal', nameHi: 'मुरथल', pos: NH44_DELHI_PANIPAT[15] },
  { name: 'Ganaur', nameHi: 'गन्नौर', pos: NH44_DELHI_PANIPAT[22] },
  { name: 'Samalkha', nameHi: 'समालखा', pos: NH44_DELHI_PANIPAT[29] },
  { name: 'Panipat', nameHi: 'पानीपत', pos: NH44_DELHI_PANIPAT[NH44_DELHI_PANIPAT.length - 1] },
];
