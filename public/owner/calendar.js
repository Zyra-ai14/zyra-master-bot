const get = (id) => document.getElementById(id);
const dateInput = get("date");
const businessSelect = get("business");
const provider = get("provider");
const calendar = get("calendar");
const status = get("status");
const dayMs = 86400000;
const compactScreen = window.matchMedia("(max-width: 640px)");
let businesses = [];
let activeRequest;
let providerBusiness;
let contactRequest;
const appointment = get("appointment");
const contact = get("appointment-contact");
const showContact = get("show-contact");

async function api(path, options = {}) {
  const response = await fetch("/owner/api" + path, options);
  if (!response.ok) throw new Error(String(response.status));
  return response.status === 204 ? null : response.json();
}

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function isoDay(instant, timezone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    year: "numeric", month: "2-digit", day: "2-digit", timeZone: timezone,
  }).formatToParts(instant);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function moveDate(days) {
  dateInput.value = new Date(Date.parse(dateInput.value) + days * dayMs).toISOString().slice(0, 10);
}

function clearContact() {
  contactRequest?.abort();
  contact.textContent = "";
  showContact.onclick = null;
  showContact.hidden = true;
}

appointment.addEventListener("close", () => {
  if (!appointment.open) clearContact();
});

function openAppointment(booking, business, time) {
  clearContact();
  get("appointment-title").textContent = booking.service;
  const fields = [
    ["Date", booking.starts_at ? isoDay(new Date(booking.starts_at), business.timezone) : booking.local_date], ["Time", time], ["Provider", booking.provider || "Unassigned"],
    ["Status", booking.status || "Booked"],
  ];
  if (booking.duration_minutes !== null) fields.push(["Duration", `${booking.duration_minutes} minutes`]);
  if (booking.price_cents !== null && /^[A-Z]{3}$/.test(booking.currency || "")) {
    fields.push(["Price", new Intl.NumberFormat(business.locale || "en", {
      style: "currency", currency: booking.currency,
    }).format(booking.price_cents / 100)]);
  }
  if (booking.original_timezone && (booking.original_timezone !== business.timezone ||
      booking.local_date !== isoDay(new Date(booking.starts_at), business.timezone))) {
    fields.push(["Originally booked", `${booking.local_date} ${booking.local_time} · ${booking.original_timezone}`]);
  }
  get("appointment-details").replaceChildren(...fields.flatMap(([label, value]) =>
    [element("dt", label), element("dd", value || "Unavailable")]));
  const selected = businesses.find(({ slug }) => slug === businessSelect.value);
  if (selected?.role === "owner") {
    showContact.hidden = false;
    showContact.disabled = false;
    showContact.onclick = async () => {
      const request = new AbortController();
      contactRequest = request;
      showContact.disabled = true;
      contact.textContent = "Loading contact…";
      try {
        const customer = await api(`/businesses/${encodeURIComponent(selected.slug)}/bookings/${booking.id}/contact`, { signal: request.signal });
        if (!request.signal.aborted) {
          contact.textContent = [customer.name, customer.phone].filter(Boolean).join(" · ") || "No customer contact on file.";
        }
      } catch (error) {
        if (request.signal.aborted) return;
        if (error.message === "401") return showLogin("Your session ended. Sign in again.");
        contact.textContent = "Customer contact is unavailable.";
        showContact.disabled = false;
      }
    };
  }
  appointment.showModal();
}

function render(data, start, days) {
  const clock = new Intl.DateTimeFormat(data.locale || "en", {
    timeZone: data.timezone, hour: "numeric", minute: "2-digit",
  });
  const label = new Intl.DateTimeFormat(data.locale || "en", {
    timeZone: "UTC", weekday: "short", month: "short", day: "numeric",
  });
  calendar.style.setProperty("--days", days);
  const columns = new Map();
  for (let index = 0; index < days; index++) {
    const date = new Date(Date.parse(start) + index * dayMs);
    const column = element("section", "");
    column.className = "day";
    column.append(element("h2", label.format(date)));
    columns.set(date.toISOString().slice(0, 10), column);
  }
  for (const booking of data.bookings) {
    const firstDay = booking.starts_at ? isoDay(new Date(booking.starts_at), data.timezone) : booking.local_date;
    const lastDay = booking.ends_at ? isoDay(new Date(Date.parse(booking.ends_at) - 1), data.timezone) : firstDay;
    for (const [day, column] of columns) {
      if (day < firstDay || day > lastDay) continue;
      const item = element("button", "");
      item.type = "button";
      item.className = "appointment";
      if (["cancelled", "canceled"].includes(booking.status?.trim().toLowerCase())) item.classList.add("cancelled");
      const time = booking.starts_at ? `${clock.format(new Date(booking.starts_at))} – ${clock.format(new Date(booking.ends_at))}` :
        `${booking.local_time || "Time unknown"} · legacy time`;
      item.append(element("strong", booking.service), element("span", time),
        element("span", `${booking.provider || "Unassigned"} · ${booking.status || "booked"}`));
      if (booking.price_cents !== null && /^[A-Z]{3}$/.test(booking.currency || "")) {
        const price = new Intl.NumberFormat(data.locale || "en", { style: "currency", currency: booking.currency }).format(booking.price_cents / 100);
        item.append(element("span", price));
      }
      if (booking.original_timezone && booking.original_timezone !== data.timezone) {
        item.append(element("span", `Originally ${booking.local_time} · ${booking.original_timezone}`));
      }
      item.onclick = () => openAppointment(booking, data, time);
      column.append(item);
    }
  }
  calendar.replaceChildren(...columns.values());
  status.textContent = data.bookings.length ? "" : "No appointments in this range.";
}

async function loadCalendar() {
  activeRequest?.abort();
  appointment.close();
  clearContact();
  const request = new AbortController();
  activeRequest = request;
  const business = businesses.find(({ slug }) => slug === businessSelect.value);
  if (!business || !dateInput.value) return;
  if (providerBusiness !== business.slug) provider.replaceChildren(new Option("All providers", ""));
  const selected = provider.value;
  const start = dateInput.value;
  const days = Number(get("view").value);
  const end = new Date(Date.parse(start) + days * dayMs).toISOString().slice(0, 10);
  const options = new URLSearchParams({ start, end, cancelled: String(get("cancelled").checked) });
  if (selected) options.set("provider", selected);
  status.textContent = "Loading appointments…";
  calendar.replaceChildren();
  try {
    const data = await api(`/businesses/${encodeURIComponent(business.slug)}/calendar?${options}`, { signal: request.signal });
    if (request.signal.aborted) return;
    provider.replaceChildren(new Option("All providers", ""), ...data.providers.map((item) =>
      new Option(item.name + (item.active ? "" : " (inactive)"), item.id)));
    provider.value = selected;
    providerBusiness = business.slug;
    get("timezone").textContent = data.timezone;
    render(data, start, days);
  } catch (error) {
    if (error.name === "AbortError") return;
    if (error.message === "401") return showLogin("Your session ended. Sign in again.");
    status.textContent = error.message === "422" ? "Choose a shorter range or a provider." : "Could not load the calendar.";
  }
}

function showLogin(message = "") {
  appointment.close();
  clearContact();
  get("login").hidden = false;
  get("dashboard").hidden = true;
  get("logout").hidden = true;
  status.textContent = message;
}

async function start() {
  try {
    ({ businesses } = await api("/businesses"));
    get("login").hidden = true;
    get("logout").hidden = false;
    if (!businesses.length) {
      status.textContent = "No business access has been granted to this account.";
      return;
    }
    businessSelect.replaceChildren(...businesses.map(({ name, slug }) => new Option(name, slug)));
    get("view").value = compactScreen.matches ? "1" : "7";
    dateInput.value = isoDay(new Date(), businesses[0].timezone);
    get("dashboard").hidden = false;
    await loadCalendar();
  } catch (error) {
    showLogin(error.message === "401" ? "" : "Owner sign-in is unavailable.");
  }
}

get("sign-in").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = get("code");
  const code = input.value.trim();
  input.value = "";
  try {
    await api("/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
    await start();
  } catch {
    status.textContent = "Could not sign in. Check the code or request a new one.";
  }
});
get("logout").onclick = async () => {
  try {
    await api("/session", { method: "DELETE" });
    activeRequest?.abort();
    calendar.replaceChildren();
    showLogin();
  } catch {
    status.textContent = "Could not sign out. Try again.";
  }
};
get("today").onclick = () => {
  dateInput.value = isoDay(new Date(), businesses.find(({ slug }) => slug === businessSelect.value).timezone);
  void loadCalendar();
};
get("previous").onclick = () => { moveDate(-Number(get("view").value)); void loadCalendar(); };
get("next").onclick = () => { moveDate(Number(get("view").value)); void loadCalendar(); };
for (const id of ["business", "date", "view", "provider", "cancelled"]) get(id).addEventListener("change", loadCalendar);
void start();
