// API-equivalent prices in US dollars per million tokens.
// A subscription is a flat fee, so these numbers show what the same usage
// would have cost on the pay-as-you-go API. Edit pricing.json next to this
// file to override any entry without touching code.
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// cacheRead defaults to 10% of input when not listed.
// Cache writes: 5-minute writes cost 1.25x input, 1-hour writes cost 2x input.
const DEFAULT_PRICES = [
  // Longest prefixes first, so "claude-opus-5-5" wins over "claude-opus-5".
  { match: 'claude-fable-5-2', input: 8, output: 40, cacheRead: 0.2 },
  { match: 'claude-mythos-5-2', input: 8, output: 40, cacheRead: 0.2 },
  { match: 'claude-fable-5-1', input: 10, output: 50 },
  { match: 'claude-mythos-5-1', input: 10, output: 50 },
  { match: 'claude-fable-5', input: 10, output: 50 },
  { match: 'claude-opus-5-5', input: 4, output: 20, cacheRead: 0.2 },
  { match: 'claude-opus-5', input: 5, output: 25 },
  { match: 'claude-opus-4-8', input: 5, output: 25 },
  { match: 'claude-opus-4-7', input: 5, output: 25 },
  { match: 'claude-opus-4-6', input: 5, output: 25 },
  { match: 'claude-opus-4-5', input: 5, output: 25 },
  { match: 'claude-opus-4', input: 15, output: 75 },
  { match: 'claude-sonnet-5-5', input: 2, output: 10, cacheRead: 0.1 },
  { match: 'claude-sonnet-5', input: 2, output: 10 },
  { match: 'claude-sonnet-4', input: 3, output: 15 },
  { match: 'claude-3-7-sonnet', input: 3, output: 15 },
  { match: 'claude-haiku-5-5', input: 0.1, output: 0.5 },
  { match: 'claude-haiku-4-5', input: 1, output: 5 },
  { match: 'claude-3-5-haiku', input: 0.8, output: 4 },
];

function loadPrices() {
  const here = dirname(fileURLToPath(import.meta.url));
  const override = join(here, '..', 'pricing.json');
  let list = DEFAULT_PRICES;
  if (existsSync(override)) {
    try {
      const extra = JSON.parse(readFileSync(override, 'utf8'));
      list = [...extra, ...DEFAULT_PRICES];
    } catch (e) {
      console.warn(`pricing.json could not be read (${e.message}); using built-in prices.`);
    }
  }
  return [...list].sort((a, b) => b.match.length - a.match.length);
}

const PRICES = loadPrices();

export function priceFor(model) {
  if (!model) return null;
  const m = model.toLowerCase().replace(/^(us\.|global\.|eu\.)?anthropic\./, '');
  return PRICES.find((p) => m.startsWith(p.match)) ?? null;
}

/**
 * @param {string} model
 * @param {{input:number, output:number, cacheWrite5m:number, cacheWrite1h:number, cacheRead:number}} t
 * @returns {number|null} cost in dollars, or null if the model is unknown
 */
export function costFor(model, t) {
  const p = priceFor(model);
  if (!p) return null;
  const cacheRead = p.cacheRead ?? p.input * 0.1;
  return (
    (t.input * p.input +
      t.output * p.output +
      t.cacheWrite5m * p.input * 1.25 +
      t.cacheWrite1h * p.input * 2 +
      t.cacheRead * cacheRead) /
    1e6
  );
}

// Chat estimates have no model recorded. Use the default chat model's price.
export const CHAT_ESTIMATE_MODEL = 'claude-sonnet-5-5';
