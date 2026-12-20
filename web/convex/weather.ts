import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, internalQuery, query } from "./_generated/server";
import { metDue, metNow, parseMet, parseOpenMeteo, type MetBackup, type OutdoorSample, type WeatherNow } from "./lib/home";
import { requireUser } from "./power";

// Погода надворі: відкритий API Open-Meteo (без ключа, дані за ліцензією CC BY 4.0).
// Місце — змінні середовища деплоймента: WEATHER_LAT і WEATHER_LON (за замовчуванням центр Києва),
// WEATHER_PLACE — підпис на сторінці. WEATHER_LAT=off вимикає опитування.
const LAT = process.env.WEATHER_LAT ?? "50.45";
const LON = process.env.WEATHER_LON ?? "30.52";
const PLACE = process.env.WEATHER_PLACE ?? "Київ";
const URL =
  `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(LAT)}&longitude=${encodeURIComponent(LON)}` +
  "&current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m" +
  "&hourly=temperature_2m&past_days=1&forecast_days=1&wind_speed_unit=ms&timeformat=unixtime&timezone=GMT";

// Запасне джерело — погодинний прогноз MET Norway (api.met.no, дані за ліцензією CC BY 4.0). Працює лише
// коли задано змінну середовища MET_USER_AGENT: служба вимагає підписувати запити назвою застосунку
// й контактом (наприклад "my-home-power github.com/<ваш-обліковий-запис>/home-power"); без підпису
// відповідає 403, тому без змінної запасне джерело вимкнено. Координати — не більше 4 знаків після коми.
const MET_UA = (process.env.MET_USER_AGENT ?? "").trim();
const coord = (x: string): string | null => {
  const n = Number(x);
  return x.trim() !== "" && Number.isFinite(n) ? String(Math.round(n * 1e4) / 1e4) : null;
};
const MET_URL =
  coord(LAT) !== null && coord(LON) !== null
    ? `https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${coord(LAT)}&lon=${coord(LON)}`
    : null;

/** Скільки останніх записів віддавати сторінці: доба з кроком 15 хв і запас. */
const MAX_SAMPLES = 130;
/** Новий запис історії не частіше, ніж раз на стільки. */
const SAMPLE_EVERY_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 3600 * 1000;

const nullable = v.union(v.number(), v.null());
const nowShape = v.object({
  t: v.number(),
  temp: v.number(),
  feels: nullable,
  hum: nullable,
  wind: nullable,
  precip: nullable,
  code: nullable,
  src: v.optional(v.literal("met")),
});
const metPoint = v.object({ t: v.number(), temp: v.number(), hum: nullable, wind: nullable, precip: nullable, code: nullable });

type MetAnswer =
  | { kind: "data"; points: MetBackup["points"]; expires: number | null; lastModified: string | null }
  | { kind: "same"; expires: number | null }
  | { kind: "failed"; error: string };

/** Один запит до MET. `since` — значення Last-Modified попередньої відповіді: без змін служба відповість 304. */
async function askMet(since: string | null, now: number): Promise<MetAnswer> {
  if (MET_URL === null) return { kind: "failed", error: "координати не задано" };
  try {
    const headers: Record<string, string> = { Accept: "application/json", "User-Agent": MET_UA };
    if (since) headers["If-Modified-Since"] = since;
    const res = await fetch(MET_URL, { headers });
    const parsedExpires = Date.parse(res.headers.get("expires") ?? "");
    const expires = Number.isFinite(parsedExpires) ? parsedExpires : null;
    if (res.status === 304) return { kind: "same", expires };
    if (!res.ok) return { kind: "failed", error: `MET HTTP ${res.status}` };
    const points = parseMet(await res.json(), now);
    if (!points) return { kind: "failed", error: "відповідь MET не розібрано" };
    return { kind: "data", points, expires, lastModified: res.headers.get("last-modified") };
  } catch (e) {
    return { kind: "failed", error: `MET: ${e instanceof Error ? e.message : "помилка запиту"}` };
  }
}

/** Опитування за розкладом (convex/crons.ts). Повертає короткий підсумок для журналу. */
export const sync = internalAction({
  args: {},
  handler: async (ctx): Promise<string> => {
    if (LAT === "off") return "Погода: вимкнено (WEATHER_LAT=off)";
    let failure: string;
    try {
      const res = await fetch(URL, { headers: { Accept: "application/json" } });
      if (res.ok) {
        const parsed = parseOpenMeteo(await res.json());
        if (parsed) {
          const added: number = await ctx.runMutation(internal.weather.save, parsed);
          return `Погода: ${parsed.now.temp} °C, записів додано ${added}`;
        }
        failure = "відповідь не розібрано";
      } else failure = `HTTP ${res.status}`;
    } catch (e) {
      failure = e instanceof Error ? e.message : "помилка запиту";
    }
    if (!MET_UA) return `Погода: ${failure}`;

    // Основне джерело не відповіло: беремо збережений погодинний прогноз MET, а якщо час — оновлюємо його.
    const at = Date.now();
    let backup: MetBackup | null = await ctx.runQuery(internal.weather.backup, {});
    let trouble = "";
    if (metDue(backup, at)) {
      const answer = await askMet(backup && backup.points.length ? backup.lastModified : null, at);
      backup = await ctx.runMutation(internal.weather.saveBackup, { at, answer });
      if (answer.kind === "failed") trouble = answer.error;
    }
    const now = backup ? metNow(backup.points, at) : null;
    if (!now) return `Погода: ${failure}; запасне джерело: ${trouble || "прогнозу на цю годину немає"}`;
    const added: number = await ctx.runMutation(internal.weather.save, { now, hourly: [] });
    return `Погода (MET Norway, бо Open-Meteo: ${failure}): ${now.temp} °C, записів додано ${added}`;
  },
});

/** Збережений запасний прогноз (для опитування за розкладом). */
export const backup = internalQuery({
  args: {},
  handler: async (ctx): Promise<MetBackup | null> => {
    const doc = await ctx.db.query("weatherBackup").first();
    if (!doc) return null;
    const { fetchedAt, expires, lastModified, triedAt, points } = doc;
    return { fetchedAt, expires, lastModified, triedAt, points };
  },
});

/**
 * Записує результат запиту до MET: нові точки, «без змін» (оновлюється лише час) або невдачу
 * (запам'ятовується час спроби, щоб не питати службу щочверть години). Повертає те, що збережено.
 */
export const saveBackup = internalMutation({
  args: {
    at: v.number(),
    answer: v.union(
      v.object({ kind: v.literal("data"), points: v.array(metPoint), expires: nullable, lastModified: v.union(v.string(), v.null()) }),
      v.object({ kind: v.literal("same"), expires: nullable }),
      v.object({ kind: v.literal("failed"), error: v.string() }),
    ),
  },
  handler: async (ctx, { at, answer }): Promise<MetBackup> => {
    const doc = await ctx.db.query("weatherBackup").first();
    const old: MetBackup = doc
      ? { fetchedAt: doc.fetchedAt, expires: doc.expires, lastModified: doc.lastModified, triedAt: doc.triedAt, points: doc.points }
      : { fetchedAt: 0, expires: null, lastModified: null, triedAt: 0, points: [] };
    const next: MetBackup =
      answer.kind === "data"
        ? { fetchedAt: at, expires: answer.expires, lastModified: answer.lastModified, triedAt: 0, points: answer.points }
        : answer.kind === "same"
          ? { ...old, fetchedAt: at, expires: answer.expires, triedAt: 0 }
          : { ...old, triedAt: at };
    if (doc) await ctx.db.replace(doc._id, next);
    else await ctx.db.insert("weatherBackup", next);
    return next;
  },
});

/**
 * Зберігає поточну погоду й дописує історію температури. Якщо історії ще немає,
 * заповнює останню добу погодинними значеннями з тієї ж відповіді.
 */
export const save = internalMutation({
  args: { now: nowShape, hourly: v.array(v.object({ t: v.number(), temp: v.number() })) },
  handler: async (ctx, { now, hourly }): Promise<number> => {
    const doc = await ctx.db.query("weatherNow").first();
    if (doc) await ctx.db.replace(doc._id, now);
    else await ctx.db.insert("weatherNow", now);

    let added = 0;
    let last = await ctx.db.query("weatherSamples").withIndex("by_t").order("desc").first();
    if (!last) {
      for (const h of hourly) {
        if (h.t > now.t - DAY_MS - 3600_000 && h.t < now.t) {
          await ctx.db.insert("weatherSamples", h);
          added++;
        }
      }
      last = await ctx.db.query("weatherSamples").withIndex("by_t").order("desc").first();
    }
    if (!last || now.t - last.t >= SAMPLE_EVERY_MS) {
      await ctx.db.insert("weatherSamples", { t: now.t, temp: now.temp });
      added++;
    }
    return added;
  },
});

/** Поточна погода й назва місця. Лише для користувача, що увійшов. */
export const now = query({
  args: {},
  handler: async (ctx): Promise<{ weather: WeatherNow; place: string } | null> => {
    await requireUser(ctx);
    const doc = await ctx.db.query("weatherNow").first();
    if (!doc) return null;
    const { t, temp, feels, hum, wind, precip, code, src } = doc;
    return { weather: { t, temp, feels, hum, wind, precip, code, ...(src ? { src } : {}) }, place: PLACE };
  },
});

/** Останні записи температури надворі у порядку зростання часу. Лише для користувача, що увійшов. */
export const samples = query({
  args: {},
  handler: async (ctx): Promise<OutdoorSample[]> => {
    await requireUser(ctx);
    const rows = await ctx.db.query("weatherSamples").withIndex("by_t").order("desc").take(MAX_SAMPLES);
    return rows.reverse().map(r => ({ t: r.t, temp: r.temp }));
  },
});
