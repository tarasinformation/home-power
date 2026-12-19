import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useQuery } from "convex/react";
import { useAuthActions } from "@convex-dev/auth/react";
import { api } from "../convex/_generated/api";
import { Chart } from "./Chart";
import { Battery, SocChart } from "./Station";
import { Climate, type Outdoor } from "./Climate";
import { DayGrid } from "./DayGrid";
import { Alert, Bolt, BoltOff, Calendar, Help, Logout, Thermometer, WeatherIcon, WifiOff } from "./Icons";
import {
  days,
  clock,
  dur,
  HISTORY_DAYS,
  dayStart,
  intervals,
  note,
  planPill,
  stations,
  time,
  TITLES,
  view,
  type DayRow,
  type PlanDay,
  type Segment,
  type SocSample,
  type StationId,
  type View,
} from "../convex/lib/logic";
import { climateView, crashed, deg, weatherFresh, weatherText, type ClimateSample, type HomePublic } from "../convex/lib/home";

/** Поточний час, що оновлюється кожні 15 с: тривалість росте, а «немає зв'язку» з'являється само. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const id = setInterval(tick, 15_000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
  return now;
}

export function StatusPage() {
  const { signOut } = useAuthActions();
  // Підписки Convex: сторінка оновлюється сама, щойно в базі змінився стан або журнал.
  const state = useQuery(api.power.state);
  const events = useQuery(api.power.events);
  // Історія заряду — окремо для кожної станції, про яку плата вже щось повідомляла.
  const marstek = useQuery(api.power.soc, state?.msoc != null ? { station: "marstek" } : "skip");
  const ecoflow = useQuery(api.power.soc, state?.soc != null ? { station: "ecoflow" } : "skip");
  const plan = useQuery(api.schedule.plan);
  const group = useQuery(api.schedule.group);
  const who = useQuery(api.power.me);
  const home = useQuery(api.home.state);
  const climate = useQuery(api.home.climate);
  const weather = useQuery(api.weather.now);
  const outdoorSamples = useQuery(api.weather.samples);
  const now = useNow();

  if (state === undefined || events === undefined) {
    return (
      <main className="app">
        <p className="loading" aria-label="Завантаження">
          <i />
          <i />
          <i />
        </p>
      </main>
    );
  }

  // Годинник телефона може відставати від сервера: «зараз» не раніше за останній сигнал.
  const at = Math.max(now, state?.lastSeen ?? 0);
  const v = view(state, events, at);
  return (
    <StatusView
      v={v}
      rows={days(state, events, at)}
      samples={{ marstek: marstek ?? [], ecoflow: ecoflow ?? [] }}
      outages={intervals(state, events, at)}
      plan={plan ?? []}
      group={group ?? null}
      who={who ?? null}
      home={home ?? null}
      climate={climate ?? []}
      outdoor={{ weather: weather?.weather ?? null, samples: outdoorSamples ?? [], place: weather?.place ?? null }}
      onSignOut={() => void signOut()}
    />
  );
}

/** Сама сторінка: лише малює готові дані, без Convex. */
export function StatusView({
  v,
  rows,
  samples,
  outages,
  plan,
  group,
  who,
  home,
  climate,
  outdoor,
  onSignOut,
}: {
  v: View;
  rows: DayRow[];
  /** Історія заряду кожної станції. */
  samples: Record<StationId, SocSample[]>;
  outages: Segment[];
  plan: PlanDay[];
  group: string | null;
  who: string | null;
  /** Плата-читач хаба й історія клімату. Поки плати немає — null і порожній список, картка не малюється. */
  home: HomePublic | null;
  climate: ClimateSample[];
  /** Погода надворі; без неї картка показує лише температуру вдома. */
  outdoor: Outdoor;
  onSignOut: () => void;
}) {
  const pill = planPill(plan, v);
  // Температура у верхній картці: лише свіжі значення, застарілі видно в картці «Температура вдома».
  const indoor = climateView(home, v.now);
  const indoorTemp = indoor && indoor.issue === null ? indoor.temp : null;
  const outdoorNow = weatherFresh(outdoor.weather, v.now) ? outdoor.weather : null;
  const [day, setDay] = useState<number | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const withPlan = withTomorrow(rows, plan, v.now);
  const list = stations(v);
  const foot = [
    v.lastSeen !== null && `сигнал плати ${time(v.lastSeen)}`,
    v.rssi !== null && `Wi-Fi ${v.rssi} dBm`,
    v.fw && `прошивка ${v.fw}`,
    // Плата-читач хаба: версія і відколи працює без перезапуску — головний показник її стабільності.
    home?.fw && `читач ${home.fw}${home.bootAt ? `, працює з ${time(home.bootAt)}` : ""}${crashed(home.rst) ? " (після збою)" : ""}`,
    who,
  ].filter(Boolean);

  return (
    <main className="app">
      <header className="topbar">
        <span className={`live${v.status === "lost" ? " off" : ""}`}>
          <i aria-hidden="true" />
          {v.status === "lost" ? "без зв'язку" : "наживо"}
        </span>
        <h1>Світло вдома</h1>
        <button type="button" className="icon-btn" aria-label="Вийти" onClick={onSignOut}>
          <Logout size={20} />
        </button>
      </header>

      <section className={`card hero s-${v.status}`} key={v.status} role="status" style={{ "--d": 0 } as CSSProperties}>
        <div className="hero-top">
          <span className="hero-icon" aria-hidden="true">
            {v.status === "on" && <Bolt size={30} />}
            {v.status === "off" && <BoltOff size={30} />}
            {v.status === "lost" && <WifiOff size={30} />}
            {v.status === "unknown" && <Help size={30} />}
          </span>
          <div>
            <p className="eyebrow">{group && plan.length ? `Черга ${group}` : "Зараз"}</p>
            <p className="hero-title">{TITLES[v.status]}</p>
          </div>
        </div>
        <p className="hero-note">{note(v)}</p>
        {(pill || indoorTemp !== null || outdoorNow) && (
          <div className="hero-pills">
            {pill && (
              <span className={`pill pill-${pill.kind}`}>
                <Calendar size={16} />
                {pill.text}
              </span>
            )}
            {indoorTemp !== null && (
              <span className="pill pill-info" aria-label={`Вдома ${deg(indoorTemp)} градуса`}>
                <Thermometer size={16} />
                вдома {deg(indoorTemp)}°
              </span>
            )}
            {outdoorNow && (
              <span className="pill pill-info" aria-label={`Надворі ${deg(outdoorNow.temp)} градуса${weatherText(outdoorNow.code) ? `, ${weatherText(outdoorNow.code)}` : ""}`}>
                <WeatherIcon code={outdoorNow.code} size={16} />
                надворі {deg(outdoorNow.temp)}°
              </span>
            )}
          </div>
        )}
        {pill?.warn && (
          <p className="hero-warn">
            <Alert size={16} />
            {pill.warn}
          </p>
        )}
      </section>

      {list.map(st => (
        <Battery key={st.id} station={st} samples={samples[st.id]} />
      ))}

      {v.status !== "unknown" && (
        <div ref={grid} className="anchor">
          <DayGrid rows={withPlan} plan={plan} now={v.now} sel={day} onSel={setDay} />
        </div>
      )}

      {list.map(st => (
        <SocChart key={st.id} station={st} samples={samples[st.id]} outages={outages} />
      ))}

      <Climate home={home} samples={climate} outages={outages} now={v.now} outdoor={outdoor} />

      {v.status !== "unknown" && (
        <section className="card" style={{ "--d": 5 } as CSSProperties}>
          <div className="card-head">
            <h2>Тиждень</h2>
            <span className="card-sub">{HISTORY_DAYS} днів</span>
          </div>
          <Chart
            rows={withPlan.slice(0, 7)}
            now={v.now}
            plan={plan}
            onPick={start => {
              setDay(start);
              grid.current?.scrollIntoView({ behavior: "smooth", block: "start" });
            }}
          />
        </section>
      )}

      <section className="card" style={{ "--d": 6 } as CSSProperties}>
        <div className="card-head">
          <h2>Відключення</h2>
          <span className="card-sub">{v.outages.length ? `разом ${dur(v.total)}` : `${HISTORY_DAYS} днів`}</span>
        </div>
        {v.outages.length === 0 ? (
          <p className="hint">Відключень не було.</p>
        ) : (
          <ul className="olist">
            {v.outages.map(o => {
              const sameDay = o.end !== null && dayStart(o.end) === dayStart(o.start);
              return (
                <li key={o.start} className={o.end === null ? "active" : undefined}>
                  <span className="o-ico" aria-hidden="true">
                    <BoltOff size={18} />
                  </span>
                  <span className="o-main">
                    <span className="o-when">
                      {time(o.start)} – {o.end === null ? "зараз" : sameDay ? clock(o.end) : time(o.end)}
                    </span>
                    {(o.end === null || o.endedBy === "lost") && (
                      <span className="o-sub">{o.end === null ? "триває" : "зник зв'язок"}</span>
                    )}
                  </span>
                  <span className="o-dur">{dur((o.end ?? v.now) - o.start)}</span>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <footer className="foot">{foot.join(" · ")}</footer>
    </main>
  );
}

/** Додає зверху рядок «завтра», якщо офіційний графік відомий хоч на якийсь день. */
function withTomorrow(rows: DayRow[], plan: PlanDay[], now: number): DayRow[] {
  if (!plan.length) return rows;
  const start = dayStart(dayStart(now) + 26 * 3600_000);
  const end = dayStart(start + 26 * 3600_000);
  return [{ start, end, segments: [], on: 0, off: 0 }, ...rows];
}
