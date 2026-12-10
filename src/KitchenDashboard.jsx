import React, { useEffect, useState } from "react";
import { TodayAtGlance } from "./MealPlanner";
import "./KitchenDashboard.css";

const selectionKey = "kitchen_calendar_selection";
const dateLabel = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long" });
const timeLabel = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });

function dayKey(date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part, index) => String(part).padStart(index === 0 ? 4 : 2, "0")).join("-");
}

function shiftDay(date, offset) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset);
}

async function fetchEvents(calendar, token, start, end, signal) {
  const params = new URLSearchParams({
    timeMin: start, timeMax: end, singleEvents: "true", orderBy: "startTime", maxResults: "250",
  });
  const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendar.id)}/events`;
  const events = [];
  do {
    const response = await fetch(`${url}?${params}`, { headers: { Authorization: `Bearer ${token}` }, signal });
    if (!response.ok) throw new Error("Could not load calendar events");
    const page = await response.json();
    events.push(...(page.items || []));
    if (page.nextPageToken) params.set("pageToken", page.nextPageToken);
    else params.delete("pageToken");
  } while (params.has("pageToken"));
  return events.filter(event => event.status !== "cancelled").map(event => ({ ...event, calendar }));
}

function eventsOnDay(events, day) {
  const next = shiftDay(day, 1);
  const key = dayKey(day);
  return events.filter(event => event.start?.date
    ? event.start.date <= key && (event.end?.date || dayKey(next)) > key
    : new Date(event.start?.dateTime) < next && new Date(event.end?.dateTime) > day
  ).sort((a, b) => {
    if (a.start.date && b.start.date) return 0;
    if (a.start.date || b.start.date) return a.start.date ? -1 : 1;
    return new Date(a.start.dateTime) - new Date(b.start.dateTime);
  });
}

function initialSelection() {
  try {
    const saved = JSON.parse(localStorage.getItem(selectionKey));
    return Array.isArray(saved) ? saved : null;
  } catch {
    return null;
  }
}

export default function KitchenDashboard({ useCalendar, fetchCalendars, onExit, onMeals }) {
  const { token, signIn, loading: connecting, error: connectionError } = useCalendar();
  const [week, setWeek] = useState(false);
  const [now, setNow] = useState(() => new Date());
  const [refresh, setRefresh] = useState(0);
  const [calendars, setCalendars] = useState(null);
  const [selected, setSelected] = useState(initialSelection);
  const [events, setEvents] = useState([]);
  const [status, setStatus] = useState("loading");
  const [calendarError, setCalendarError] = useState(false);
  const [keepAwake, setKeepAwake] = useState(false);
  const [awakeStatus, setAwakeStatus] = useState("");
  const firstDay = shiftDay(now, week ? -((now.getDay() + 6) % 7) : 0);
  const days = Array.from({ length: week ? 7 : 1 }, (_, index) => shiftDay(firstDay, index));
  const start = firstDay.toISOString();
  const end = shiftDay(firstDay, days.length).toISOString();

  useEffect(() => {
    const update = () => setNow(new Date());
    const clock = setInterval(update, 15000);
    const refreshData = () => {
      if (document.visibilityState === "visible") {
        update();
        setRefresh(count => count + 1);
      }
    };
    const timer = setInterval(refreshData, 5 * 60 * 1000);
    document.addEventListener("visibilitychange", refreshData);
    return () => {
      clearInterval(clock);
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshData);
    };
  }, []);

  useEffect(() => {
    if (!token) return;
    let active = true;
    fetchCalendars(token).then(list => {
      if (!active) return;
      setCalendars(list.filter(calendar => !calendar.hidden));
      setCalendarError(false);
    }).catch(() => { if (active) setCalendarError(true); });
    return () => { active = false; };
  }, [token, fetchCalendars, refresh]);

  useEffect(() => {
    if (!token || !calendars) return;
    const controller = new AbortController();
    const visible = calendars.filter(calendar => selected ? selected.includes(calendar.id) : calendar.selected || calendar.primary);
    setStatus("loading");
    Promise.allSettled(visible.map(calendar => fetchEvents(calendar, token, start, end, controller.signal))).then(results => {
      if (controller.signal.aborted) return;
      const available = results.flatMap(result => result.status === "fulfilled" ? result.value : []);
      const failed = results.filter(result => result.status === "rejected").length;
      setEvents(available);
      setStatus(failed ? (failed === results.length ? "error" : "partial") : "ready");
    });
    return () => controller.abort();
  }, [token, calendars, selected, start, end]);

  useEffect(() => {
    if (!keepAwake) return;
    let lock;
    let active = true;
    let requesting = false;
    async function acquire() {
      if (document.visibilityState !== "visible" || requesting || (lock && !lock.released)) return;
      requesting = true;
      try {
        const requested = await navigator.wakeLock.request("screen");
        if (!active) { await requested.release(); return; }
        lock = requested;
        setAwakeStatus("Screen awake");
        lock.addEventListener("release", () => { if (active) setAwakeStatus("Screen wake lock released"); });
      } catch {
        if (active) setAwakeStatus("Keep screen on is unavailable in this browser or power mode.");
      } finally {
        requesting = false;
      }
    }
    acquire();
    document.addEventListener("visibilitychange", acquire);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", acquire);
      lock?.release().catch(() => {});
    };
  }, [keepAwake]);

  function isSelected(calendar) {
    return selected ? selected.includes(calendar.id) : Boolean(calendar.selected || calendar.primary);
  }

  function toggleCalendar(calendar) {
    const current = calendars.filter(isSelected).map(item => item.id);
    const next = isSelected(calendar) ? current.filter(id => id !== calendar.id) : [...current, calendar.id];
    localStorage.setItem(selectionKey, JSON.stringify(next));
    setEvents([]);
    setSelected(next);
  }

  return (
    <main className="kitchen-dashboard">
      <header className="kitchen-header">
        <div><h1>{timeLabel.format(now)}</h1><p>{dateLabel.format(now)}</p></div>
        <div className="kitchen-controls">
          <button onClick={onMeals}>Meal Planner</button>
          <button aria-pressed={keepAwake} onClick={() => { setAwakeStatus(""); setKeepAwake(!keepAwake); }}>Keep screen on</button>
          <button onClick={onExit}>Exit Kitchen</button>
          {awakeStatus && <span role="status">{awakeStatus}</span>}
        </div>
      </header>
      <div className={`kitchen-layout${week ? " kitchen-week" : ""}`}>
        <section className="kitchen-panel">
          <div className="kitchen-calendar-bar">
            <h2>Family calendar</h2>
            <div className="kitchen-controls">
              <button aria-pressed={!week} onClick={() => setWeek(false)}>Today</button>
              <button aria-pressed={week} onClick={() => setWeek(true)}>Week</button>
            </div>
          </div>
          {!token ? (
            <div>
              {connectionError && <p role="status">{connectionError}</p>}
              <button disabled={connecting} onClick={signIn}>{connecting ? "Connecting…" : "Connect Google Calendar"}</button>
            </div>
          ) : <>
            <details className="kitchen-calendar-picker">
              <summary>Choose calendars</summary>
              <div>{(calendars || []).map(calendar => (
                <label key={calendar.id}><input type="checkbox" checked={isSelected(calendar)} onChange={() => toggleCalendar(calendar)} /> {calendar.summaryOverride || calendar.summary}</label>
              ))}</div>
            </details>
            {(calendarError || status === "error" || status === "partial") && (
              <p role="status">{status === "partial" ? "Some calendars could not be loaded." : "Calendar data is temporarily unavailable."} <button onClick={() => setRefresh(count => count + 1)}>Retry</button></p>
            )}
            {!calendarError && status !== "error" && (
              calendars && !calendars.length ? <p>No calendars found.</p> :
              calendars && !calendars.some(isSelected) ? <p>Choose calendars to display.</p> :
              status === "loading" && !events.length ? <p>Loading calendar…</p> :
              <div className="kitchen-days">
                {days.map(day => {
                  const daily = eventsOnDay(events, day);
                  return <section className="kitchen-day" key={dayKey(day)} aria-current={dayKey(day) === dayKey(now) ? "date" : undefined}>
                    {week && <h3>{day.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })}</h3>}
                    {daily.length ? <ul>{daily.map(event => (
                      <li key={`${event.calendar.id}:${event.id}`} style={{ borderInlineStartColor: event.calendar.backgroundColor }}>
                        <small>{event.start.date ? "All day" : timeLabel.format(new Date(event.start.dateTime))}</small>
                        <strong>{event.summary || "Busy"}</strong>
                        <small>{event.calendar.summaryOverride || event.calendar.summary}</small>
                      </li>
                    ))}</ul> : <p>{status === "ready" ? "No events" : "Events unavailable"}</p>}
                  </section>;
                })}
              </div>
            )}
          </>}
        </section>
        <TodayAtGlance displayOnly refresh={refresh} key={dayKey(now)} />
      </div>
    </main>
  );
}
