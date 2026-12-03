import { config } from "./config";

export interface Quote {
  ts: Date;
  bid: number;
  ask: number;
  tradeable: boolean;
  source: string;
}

export interface Candle {
  ts: Date;
  o: number;
  h: number;
  l: number;
  c: number;
  volume: number;
  complete: boolean;
}

// Spot FX trades Sunday ~21:00/22:00 UTC to Friday ~21:00/22:00 UTC (depends on US DST).
// Use the widest closed window here; OANDA's `tradeable` flag handles the edges.
export function fxMarketOpen(now = new Date()): boolean {
  const day = now.getUTCDay();
  const h = now.getUTCHours();
  if (day === 6) return false;
  if (day === 5 && h >= 22) return false;
  if (day === 0 && h < 21) return false;
  return true;
}

// The practice API intermittently answers 401 "Insufficient authorization" (and 5xx during
// maintenance) for a valid token; the next request usually succeeds. Retry those a few times.
const RETRYABLE = new Set([401, 429, 500, 502, 503, 504]);
const RETRY_DELAYS_MS = [400, 1200, 2500];

// True inside the configured New York-time window (default 16:30-18:30, which covers the daily
// 5 PM rollover, the Friday close and the first 90 minutes after the Sunday open). Using New York
// time keeps it aligned with the FX day across daylight-saving changes.
export function inQuietHours(now = new Date(), window = config.quietHoursNy): boolean {
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(window.trim());
  if (!m) return false;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const mins = get("hour") * 60 + get("minute");
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  return start <= end ? mins >= start && mins < end : mins >= start || mins < end;
}

async function oanda<T>(path: string): Promise<T> {
  if (!config.oandaApiKey) throw new Error("OANDA_API_KEY is not set");
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${config.oandaBaseUrl}${path}`, {
      headers: { Authorization: `Bearer ${config.oandaApiKey}`, "Accept-Datetime-Format": "RFC3339" },
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return (await res.json()) as T;
    if (RETRYABLE.has(res.status) && attempt < RETRY_DELAYS_MS.length) {
      await res.body?.cancel();
      await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
      continue;
    }
    throw new Error(
      `OANDA ${path.split("?")[0]} → ${res.status} after ${attempt + 1} tries: ${(await res.text()).slice(0, 200)}`,
    );
  }
}

export async function getQuote(): Promise<Quote> {
  if (config.priceSource === "mock") return mockQuote(new Date());
  if (!config.oandaAccountId) throw new Error("OANDA_ACCOUNT_ID is not set");
  const data = await oanda<{
    prices: { time: string; tradeable: boolean; bids: { price: string }[]; asks: { price: string }[] }[];
  }>(`/v3/accounts/${config.oandaAccountId}/pricing?instruments=${config.instrument}`);
  const p = data.prices[0];
  // Around the weekly close OANDA can return the instrument with an empty book: treat as closed.
  if (!p?.bids?.length || !p?.asks?.length) {
    return { ts: new Date(), bid: NaN, ask: NaN, tradeable: false, source: "oanda" };
  }
  return {
    ts: new Date(p.time),
    bid: Number(p.bids[0].price),
    ask: Number(p.asks[0].price),
    tradeable: p.tradeable,
    source: "oanda",
  };
}

export async function getCandles(granularity: "M5" | "H1", count: number): Promise<Candle[]> {
  if (config.priceSource === "mock") return mockCandles(granularity, count);
  const data = await oanda<{
    candles: { time: string; complete: boolean; volume: number; mid: { o: string; h: string; l: string; c: string } }[];
  }>(`/v3/instruments/${config.instrument}/candles?granularity=${granularity}&count=${count}&price=M`);
  return data.candles.map((c) => ({
    ts: new Date(c.time),
    o: Number(c.mid.o),
    h: Number(c.mid.h),
    l: Number(c.mid.l),
    c: Number(c.mid.c),
    volume: c.volume,
    complete: c.complete,
  }));
}

// Mid price of the first 1-minute candle at or after `at` (its open), or null if OANDA has none yet
// (e.g. `at` falls in the weekend and the market hasn't reopened). `at` must be in the past.
export async function getMidAt(at: Date): Promise<{ ts: Date; mid: number } | null> {
  if (config.priceSource === "mock") return { ts: at, mid: mockMid(at.getTime()) };
  const data = await oanda<{ candles: { time: string; mid: { o: string } }[] }>(
    `/v3/instruments/${config.instrument}/candles?granularity=M1&price=M&count=1&from=${encodeURIComponent(at.toISOString())}`,
  );
  const c = data.candles[0];
  return c ? { ts: new Date(c.time), mid: Number(c.mid.o) } : null;
}

// ---- Mock feed (PRICE_SOURCE=mock): deterministic wiggle + noise, for local testing only ----

function mockMid(t: number): number {
  const hours = t / 3.6e6;
  return 1.085 + 0.004 * Math.sin(hours / 7) + 0.0015 * Math.sin(hours * 1.3) + 0.0003 * Math.sin(hours * 17);
}

function mockQuote(ts: Date): Quote {
  const mid = mockMid(ts.getTime()) + (Math.random() - 0.5) * 0.0001;
  const half = 0.00006;
  return { ts, bid: +(mid - half).toFixed(5), ask: +(mid + half).toFixed(5), tradeable: true, source: "mock" };
}

function mockCandles(granularity: "M5" | "H1", count: number): Candle[] {
  const step = granularity === "M5" ? 5 * 60e3 : 3.6e6;
  const end = Math.floor(Date.now() / step) * step;
  return Array.from({ length: count }, (_, i) => {
    const t0 = end - (count - 1 - i) * step;
    const pts = [0, 0.25, 0.5, 0.75, 1].map((f) => mockMid(t0 + f * step));
    return {
      ts: new Date(t0),
      o: pts[0],
      h: Math.max(...pts),
      l: Math.min(...pts),
      c: pts[4],
      volume: 100,
      complete: i < count - 1,
    };
  });
}
