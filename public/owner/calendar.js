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

const changeForm = get("booking-change");
const changeConfirmation = get("change-confirmation");
const changeStatus = get("change-status");
const previewButton = get("change-preview");
const applyButton = get("change-apply");
let changeRequest;

function clearChange() {
  changeRequest?.abort();
  changeForm.reset();
  changeForm.hidden = true;
  changeForm.onsubmit = null;
  changeForm.oninput = null;
  changeConfirmation.hidden = true;
  changeStatus.textContent = "";
  applyButton.onclick = null;
}

function configureChange(booking, business) {
  if (!business.allow_changes || booking.status !== "booked" || Date.parse(booking.starts_at) <= Date.now() || !booking.starts_at) return;
  const path = `/businesses/${encodeURIComponent(businessSelect.value)}/bookings/${booking.id}/changes`;
  const actionField = get("change-action");
  const dateField = get("change-date");
  const timeField = get("change-time");
  changeForm.hidden = false;
  previewButton.disabled = false;
  get("change-destination").hidden = false;
  dateField.value = isoDay(new Date(booking.starts_at), business.timezone);
  timeField.value = new Intl.DateTimeFormat("sv-SE", {
    hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: business.timezone,
  }).format(new Date(booking.starts_at));
  dateField.required = timeField.required = true;

  const sendChange = (suffix, payload, signal) => api(path + suffix, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal,
  });

  changeForm.oninput = () => {
    changeRequest?.abort();
    previewButton.disabled = false;
    changeConfirmation.hidden = true;
    changeStatus.textContent = "";
    get("change-destination").hidden = actionField.value === "cancel";
    dateField.required = timeField.required = actionField.value === "reschedule";
  };

  changeForm.onsubmit = async (event) => {
    event.preventDefault();
    const request = new AbortController();
    changeRequest?.abort();
    changeRequest = request;
    previewButton.disabled = true;
    changeConfirmation.hidden = true;
    changeStatus.textContent = "Checking change…";
    try {
      const { token, action, current, proposed } = await sendChange("", {
        action: actionField.value, date: dateField.value, time: timeField.value, reason: get("change-reason").value,
      }, request.signal);
      if (request.signal.aborted) return;
      const original = `${current.local_date} at ${current.local_time} (${current.timezone})`;
      get("change-summary").textContent = action === "cancel"
        ? `Cancel the appointment on ${original}?`
        : `Move the appointment from ${original} to ${proposed.date} at ${proposed.time} (${proposed.timezone})? ${proposed.duration} minutes, ${proposed.price}.`;
      applyButton.textContent = action === "cancel" ? "Confirm cancellation" : "Confirm reschedule";
      applyButton.disabled = false;
      changeConfirmation.hidden = false;
      changeStatus.textContent = "";
      applyButton.onclick = async () => {
        const confirmation = new AbortController();
        changeRequest = confirmation;
        applyButton.disabled = previewButton.disabled = true;
        for (const input of changeForm.querySelectorAll("input, select")) input.disabled = true;
        try {
          await sendChange("/confirm", { token }, confirmation.signal);
          if (confirmation.signal.aborted) return;
          await loadCalendar();
          status.textContent = action === "cancel" ? "Appointment cancelled." : "Appointment rescheduled.";
        } catch (error) {
          if (confirmation.signal.aborted) return;
          if (error.message === "401") return showLogin("Your session ended. Sign in again.");
          changeStatus.textContent = error.message === "409"
            ? "The quote expired or the appointment changed. Review it again."
            : "The change could not be confirmed. Refresh before retrying.";
          changeConfirmation.hidden = true;
        } finally {
          for (const input of changeForm.querySelectorAll("input, select")) input.disabled = false;
          previewButton.disabled = false;
        }
      };
    } catch (error) {
      if (!request.signal.aborted) changeStatus.textContent = error.message === "409"
        ? "This booking or the requested time is unavailable." : "Could not preview the change.";
    } finally {
      if (!request.signal.aborted) previewButton.disabled = false;
    }
  };
}

function clearContact() {
  contactRequest?.abort();
  contact.textContent = "";
  showContact.onclick = null;
  showContact.hidden = true;
  clearChange();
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
  configureChange(booking, business);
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

async function showLogin(message = "") {
  appointment.close();
  clearContact();
  get("login").hidden = false;
  get("dashboard").hidden = true;
  get("logout").hidden = true;
  status.textContent = message;
  try {
    const { managed, loginCodes } = await api("/auth/options");
    if (get("login").hidden) return;
    get("managed-sign-in").hidden = !managed;
    get("sign-in").hidden = !loginCodes;
    if (!managed && !loginCodes) status.textContent = "Owner sign-in is unavailable.";
  } catch {
    status.textContent = "Owner sign-in is unavailable.";
  }
}

get("managed-sign-in").onclick = async () => {
  const button = get("managed-sign-in");
  button.disabled = true;
  try {
    const { authorizationUrl } = await api("/auth/oidc/start", { method: "POST" });
    location.assign(authorizationUrl);
  } catch {
    status.textContent = "Could not start organisation sign-in.";
    button.disabled = false;
  }
};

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
    const outcome = new URLSearchParams(location.search).get("signin");
    if (outcome) history.replaceState(null, "", location.pathname);
    showLogin(error.message !== "401" ? "Owner sign-in is unavailable." :
      outcome === "access" ? "Your organisation account has no dashboard access." :
      outcome === "failed" ? "Organisation sign-in could not be completed. Try again." : "");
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
