const get = (id) => document.getElementById(id);
const select = get("business");
const status = get("status");
const retry = get("retry");
const labels = {
  scheduled: "Scheduled", arrived: "Arrived", in_progress: "In progress",
  completed: "Completed", no_show: "No-show", cancelled: "Cancelled",
};
let controller;

async function api(path, signal) {
  const response = await fetch("/owner/api" + path, { signal });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

function node(tag, text) {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}

function calendarPath(slug, day) {
  const query = new URLSearchParams({ business: slug });
  if (day) query.set("date", day);
  return "/owner/?" + query;
}

function render(data, slug) {
  const locale = data.locale || "en";
  const number = new Intl.NumberFormat(locale);
  const instant = new Intl.DateTimeFormat(locale, { weekday: "short", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", timeZone: data.timezone });
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "full", timeZone: "UTC" });
  const dateKey = new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeZone: data.timezone });
  get("context").textContent = [data.name, date.format(new Date(data.today + "T00:00Z")), data.timezone].join(" · ");
  get("today-count").textContent = number.format(data.today_total);
  get("customers-count").textContent = number.format(data.recent_customers);
  get("attendance-note").textContent = !data.attendance_enabled ? "Attendance tracking is not enabled." :
    !data.today_total ? "No appointments are recorded for today." : "";
  get("attendance").replaceChildren(...(data.attendance_enabled && data.today_total ? Object.entries(labels).map(([key, label]) => {
    const entry = node("div", "");
    entry.append(node("dt", label), node("dd", number.format(data.attendance[key] ?? 0)));
    return entry;
  }) : []));
  get("upcoming").replaceChildren(...(data.upcoming.length ? data.upcoming.map((item) => {
    const row = node("li", "");
    const time = new Date(item.starts_at);
    const link = node("a", item.service || "Appointment");
    link.href = calendarPath(slug, dateKey.format(time));
    row.append(link, node("span", [instant.format(time), item.provider || "Unassigned"].join(" · ")));
    return row;
  }) : [node("li", "No upcoming appointments with a confirmed time.")]));
}

async function load() {
  controller?.abort();
  const request = new AbortController();
  controller = request;
  const slug = select.value;
  get("summary").hidden = true;
  get("context").textContent = "";
  retry.hidden = true;
  status.hidden = false;
  status.textContent = "Loading overview…";
  get("calendar-link").href = calendarPath(slug);
  get("account").href = calendarPath(slug);
  try {
    const overview = await api("/businesses/" + encodeURIComponent(slug) + "/overview", request.signal);
    if (request.signal.aborted) return;
    render(overview, slug);
    status.hidden = true;
    get("summary").hidden = false;
  } catch (error) {
    if (request.signal.aborted) return;
    status.textContent = error.message === "401" ? "Your session ended. Sign in from the calendar." :
      error.message === "404" ? "Overview access is unavailable for this business." : "Could not load the overview.";
    retry.hidden = ["401", "404"].includes(error.message);
  }
}

async function start() {
  retry.hidden = true;
  try {
    const { businesses } = await api("/businesses");
    const owners = businesses.filter(({ role }) => role === "owner");
    if (!owners.length) {
      status.textContent = "Owner access is required for the overview. Your calendar is still available.";
      return;
    }
    select.replaceChildren(...owners.map(({ name, slug }) => new Option(name, slug)));
    const preferred = new URLSearchParams(location.search).get("business");
    if (owners.some(({ slug }) => slug === preferred)) select.value = preferred;
    get("business-field").hidden = false;
    await load();
  } catch (error) {
    status.textContent = error.message === "401" ? "Sign in from the calendar to open your overview." : "Could not load your businesses.";
    retry.hidden = error.message === "401";
  }
}
select.onchange = load;
retry.onclick = () => select.value ? load() : start();
void start();
