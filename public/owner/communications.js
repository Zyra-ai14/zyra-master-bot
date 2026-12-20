const get = (id) => document.getElementById(id);
const chooser = get("business");
const status = get("status");
const names = {
  confirmation: "Booking confirmation", reminder: "Appointment reminder", cancellation: "Cancellation",
  reschedule: "Reschedule", follow_up: "Post-appointment follow-up", rebooking: "Rebooking reminder", no_show: "No-show follow-up", campaign: "Retention campaign",
};
const minuteLabels = { reminder: "Minutes before appointment", follow_up: "Minutes after completion", rebooking: "Minutes after completion", no_show: "Minutes after recording no-show" };
const stateLabels = { queued: "Queued", simulated: "Simulated", suppressed: "Suppressed", obsolete: "Obsolete", expired: "Expired", failed: "Failed" };
let current;
let generation = 0;
let payloadId;
let busy = false;

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}
async function api(path, method = "GET", payload) {
  const response = await fetch("/owner/api" + path, { method,
    ...(payload ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) } : {}) });
  const body = response.headers.get("Content-Type")?.includes("application/json") ? await response.json() : {};
  if (!response.ok) throw new Error(body.error || (response.status === 401 ? "Sign in from the calendar." : "Communication settings are unavailable."));
  return body;
}
const route = () => `/businesses/${encodeURIComponent(chooser.value)}/communications`;

function control(label, type, value, key, bounds) {
  const wrapper = element("label", label);
  const input = document.createElement(type === "textarea" || type === "select" ? type : "input");
  input.dataset.key = key;
  if (type === "select") {
    input.replaceChildren(new Option("Standard", "standard"), new Option("Warm", "warm"));
  } else if (type === "textarea") {
    input.rows = 3;
    input.maxLength = 600;
    input.required = true;
  } else {
    input.type = type;
    if (bounds) [input.min, input.max] = bounds;
    if (type === "number") input.required = true;
  }
  if (type === "checkbox") {
    wrapper.className = "availability-check";
    input.checked = value;
    wrapper.prepend(input);
  } else {
    input.value = value;
    wrapper.append(input);
  }
  return wrapper;
}

function render() {
  const { settings, timezone, history } = current;
  get("timezone").textContent = timezone;
  get("channel").value = settings.channel;
  get("start-hour").value = settings.start_hour;
  get("end-hour").value = settings.end_hour;
  get("history-days").value = settings.history_days;
  get("rules").replaceChildren(...Object.entries(names).map(([kind, name]) => {
    const rule = settings.rules[kind];
    const group = element("fieldset", "");
    group.dataset.kind = kind;
    group.append(element("legend", name), control("Enabled", "checkbox", rule.enabled, "enabled"));
    if (minuteLabels[kind]) group.append(control(minuteLabels[kind], "number", rule.minutes, "minutes", [kind === "reminder" ? 1 : 0, 259200]));
    if (rule.style !== undefined) group.append(control("Message tone", "select", rule.style, "style"));
    else {
      group.append(control("Marketing message", "textarea", rule.template, "template"),
        element("p", kind === "campaign" ? "Available placeholder: {business}" : "Available placeholders: {business}, {service}, {appointment}"));
    }
    return group;
  }));
  get("campaign").hidden = !settings.rules.campaign.enabled;
  renderHistory(history, timezone);
}

function renderHistory(history, timezone) {
  const time = new Intl.DateTimeFormat(undefined, { dateStyle:"medium", timeStyle:"short", timeZone:timezone || "UTC" });
  get("delivery-history").replaceChildren(...(history.length ? history.map((job) => element("li",
    `${names[job.kind]} · ${stateLabels[job.state]} · ${job.channel.toUpperCase()} · ${time.format(new Date(job.finished_at || job.due_at))}`
    + (job.attempts ? ` · ${job.attempts} attempt${job.attempts === 1 ? "" : "s"}` : "")
  )) : [element("li", "No simulation history yet.")]));
}

async function load(historyOnly = false) {
  const token = ++generation;
  if (!historyOnly) get("workspace").hidden = true;
  if (!chooser.value) return;
  try {
    const data = await api(route());
    if (token !== generation) return;
    if (historyOnly) renderHistory(data.history, data.timezone);
    else {
      current = data;
      render();
      get("workspace").hidden = false;
    }
  } catch (error) { if (token === generation) status.textContent = error.message; }
}
get("settings").onsubmit = async (event) => {
  event.preventDefault();
  if (!current || busy) return;
  busy = true;
  const selected = chooser.value;
  const rules = Object.fromEntries([...get("rules").children].map((group) => [group.dataset.kind,
    Object.fromEntries([...group.querySelectorAll("[data-key]")].map((entry) => [entry.dataset.key,
      entry.type === "checkbox" ? entry.checked : entry.type === "number" ? entry.valueAsNumber : entry.value]))]));
  try {
    await api(route(), "PUT", {
      version: current.settings.version, channel: get("channel").value, start_hour: get("start-hour").valueAsNumber,
      end_hour: get("end-hour").valueAsNumber, history_days: get("history-days").valueAsNumber, rules,
    });
    if (selected === chooser.value) { await load(); status.textContent = "Communication settings saved."; }
  } catch (error) { if (selected === chooser.value) status.textContent = error.message; }
  finally { busy = false; }
};
get("campaign").oninput = () => { payloadId = undefined; };
get("campaign").onsubmit = async (event) => {
  event.preventDefault();
  if (busy) return;
  busy = true;
  const selected = chooser.value;
  try {
    payloadId ??= crypto.randomUUID();
    const { queued } = await api(route() + "/campaigns", "POST", {
      requestId: payloadId, localTime: get("campaign-at").value, confirm: get("campaign-confirm").checked,
    });
    if (selected === chooser.value) {
      status.textContent = `${queued} recipient${queued === 1 ? "" : "s"} queued for simulation.`;
      void load(true);
    }
  } catch (error) { if (selected === chooser.value) status.textContent = error.message; }
  finally { busy = false; }
};
chooser.onchange = () => { payloadId = undefined; status.textContent = ""; void load(); };
get("refresh-history").onclick = () => load(true);

try {
  const { businesses, simulation } = await api("/businesses");
  if (!simulation) throw new Error("Communication simulation is not available.");
  const owners = businesses.filter(({ role }) => role === "owner");
  chooser.replaceChildren(...owners.map(({ slug, name }) => new Option(name, slug)));
  const chosen = new URLSearchParams(location.search).get("business");
  if (owners.some(({ slug }) => slug === chosen)) chooser.value = chosen;
  if (!chooser.value) status.textContent = "No owner access has been granted.";
  else await load();
} catch (error) { status.textContent = error.message; }
