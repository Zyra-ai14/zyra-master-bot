const get = (id) => document.getElementById(id);
const businessSelect = get("business");
const status = get("status");
const dayNames = { mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday", sun: "Sunday" };
const checkLabels = { identity: "Business name and brand", regional: "Time zone, currency and locale",
  hours: "Opening hours", catalogue: "Active services and eligible providers", knowledge: "Published contact details and at least one FAQ or policy" };
let data;
let closures = [];
let generation = 0;
let saving = false;

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}
function button(text, click) {
  const control = element("button", text);
  control.type = "button";
  control.onclick = click;
  return control;
}
async function api(path, method = "GET", payload) {
  const response = await fetch("/owner/api" + path, { method,
    ...(payload ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) } : {}) });
  const result = response.headers.get("Content-Type")?.includes("application/json") ? await response.json() : {};
  if (!response.ok) throw new Error(result.error || (response.status === 401 ? "Sign in from the calendar." : "Business setup is unavailable."));
  return result;
}
const route = () => `/businesses/${encodeURIComponent(businessSelect.value)}/setup`;

function inputLabel(label, type, value) {
  const wrapper = element("label", label);
  const input = document.createElement("input");
  input.type = type;
  input.value = value;
  input.required = true;
  wrapper.append(input);
  return wrapper;
}
function addPeriod(container, open = "09:00", close = "17:00") {
  const row = element("div", "");
  row.className = "availability-inputs";
  row.append(inputLabel("Opens", "time", open), inputLabel("Closes (00:00 = midnight)", "time", close === "24:00" ? "00:00" : close),
    button("Remove period", () => row.remove()));
  container.append(row);
}
function renderClosures() {
  get("closures").replaceChildren(...closures.map((date) => {
    const item = element("li", date + " ");
    item.append(button("Remove", () => { closures = closures.filter((value) => value !== date); renderClosures(); }));
    return item;
  }));
}
function renderService() {
  const service = data.services.find(({ id }) => String(id) === get("service").value);
  get("service-name").value = service?.name ?? "";
  get("price").value = service?.price_cents ?? "";
  get("duration").value = service?.duration_minutes ?? "";
  get("description").value = service?.description ?? "";
  get("aliases").value = service?.aliases.join("\n") ?? "";
  get("service-active").checked = service?.is_active ?? !data.business.assistant_active;
}
function renderProvider() {
  const provider = data.providers.find(({ id }) => String(id) === get("provider").value);
  get("provider-name").value = provider?.name ?? "";
  get("provider-active").checked = provider?.is_active ?? true;
  get("eligibility").replaceChildren(...data.services.map((service) => {
    const label = element("label", service.name + (service.is_active ? "" : " (inactive)"));
    label.className = "availability-check";
    const check = document.createElement("input");
    check.type = "checkbox";
    check.value = service.id;
    check.checked = provider?.service_ids.includes(service.id) ?? false;
    label.prepend(check);
    return label;
  }));
}
function render() {
  const { business, checks, preview } = data;
  const draft = !business.assistant_active && !business.setup_activated_at;
  get("workspace").hidden = false;
  get("setup-navigation").hidden = false;
  get("live-rules").hidden = draft;
  get("checks").replaceChildren(...Object.entries(checkLabels).map(([key, label]) =>
    element("li", (checks[key] ? "Ready · " : "Needed · ") + label)));
  get("knowledge").href = "/owner/front-desk.html?business=" + encodeURIComponent(business.slug);
  get("availability").href = "/owner/availability.html?business=" + encodeURIComponent(business.slug);
  get("activate").hidden = !draft;
  get("confirm").checked = false;
  get("publish").disabled = true;
  for (const id of ["settings", "service-form", "provider-form"]) get(id).hidden = false;
  for (const id of ["timezone", "currency", "add-closure"]) get(id).disabled = !draft;
  get("name").value = business.name;
  get("accent").value = business.brand_accent || "#0c6252";
  get("timezone").value = business.timezone;
  get("currency").value = business.booking_currency;
  get("locale").value = business.locale;
  closures = [...business.closure_dates];
  renderClosures();
  const hours = get("hours");
  hours.replaceChildren();
  for (const [day, name] of Object.entries(dayNames)) {
    const group = element("fieldset", "");
    group.dataset.day = day;
    const periods = element("div", "");
    for (const [open, close] of business.booking_hours?.[day] ?? []) addPeriod(periods, open, close);
    group.append(element("legend", name), periods, button("Add opening period", () => addPeriod(periods)));
    hours.append(group);
  }
  get("service").replaceChildren(new Option("New service", ""), ...data.services.filter((item) => draft || !item.is_active).map((item) => new Option(item.name, item.id)));
  get("provider").replaceChildren(new Option("New provider", ""), ...data.providers.map((item) => new Option(item.name, item.id)));
  get("price-label").textContent = `Enter the price in ${business.booking_currency} minor units, for example 4950 for 49.50 in GBP.`;
  renderService();
  renderProvider();
  get("preview-name").textContent = preview.name + " · " + preview.timezone + " · " + preview.currency;
  get("preview-services").replaceChildren(...preview.services.map((item) => {
    const format = new Intl.NumberFormat(business.locale, { style: "currency", currency: preview.currency });
    const minor = 10 ** format.resolvedOptions().maximumFractionDigits;
    return element("li", `${item.name} · ${format.format(item.price_cents / minor)} · ${item.duration_minutes} min`);
  }));
  get("preview-contact").textContent = [preview.phone, preview.email].filter(Boolean).join(" · ");
  get("preview-faqs").replaceChildren(...preview.faqs.flatMap((item) => [element("dt", item.question), element("dd", item.answer)]));
}

async function load() {
  const current = ++generation;
  data = undefined;
  get("workspace").hidden = true;
  if (!businessSelect.value) return;
  try {
    const snapshot = await api(route());
    if (current !== generation) return;
    data = snapshot;
    render();
  } catch (error) { if (current === generation) status.textContent = error.message; }
}
async function setupList(preferred) {
  const { businesses, onboarding } = await api("/businesses");
  if (!onboarding) throw new Error("Business setup is not available.");
  get("create").hidden = !(await api("/setup")).remaining;
  const ownerBusinesses = businesses.filter(({ role }) => role === "owner");
  businessSelect.replaceChildren(...ownerBusinesses.map(({ name, slug }) => new Option(name, slug)));
  if (ownerBusinesses.some(({ slug }) => slug === preferred)) businessSelect.value = preferred;
  await load();
}
async function save(payload) {
  if (!data || saving) return;
  saving = true;
  const current = generation;
  try {
    await api(route(), "PUT", { ...payload, version: data.business.setup_version });
    if (current === generation) {
      await load();
      status.textContent = payload.action === "activate" ? "Customer assistant is active." : "Progress saved.";
    }
  } catch (error) { if (current === generation) status.textContent = error.message; }
  finally { saving = false; }
}

get("create").onsubmit = async (event) => {
  event.preventDefault();
  if (saving) return;
  saving = true;
  try {
    const { slug } = await api("/setup/businesses", "POST", { name: get("new-name").value, slug: get("new-slug").value });
    await setupList(slug);
    status.textContent = "Draft created. The customer assistant is private until activation.";
    event.target.reset();
  } catch (error) { status.textContent = error.message; }
  finally { saving = false; }
};
get("settings").onsubmit = (event) => {
  event.preventDefault();
  const hours = Object.fromEntries([...get("hours").children].map((field) => [field.dataset.day,
    [...field.querySelectorAll(".availability-inputs")].map((row) => {
      const [open, close] = row.querySelectorAll("input");
      return [open.value, close.value === "00:00" ? "24:00" : close.value];
    })]));
  void save({ action: "settings", name: get("name").value, accent: get("accent").value,
    timezone: get("timezone").value, currency: get("currency").value, language: get("locale").value, hours, closures });
};
get("service-form").onsubmit = (event) => {
  event.preventDefault();
  void save({ action: "service", id: Number(get("service").value) || undefined,
    name: get("service-name").value, description: get("description").value, price: get("price").valueAsNumber,
    duration: get("duration").valueAsNumber, aliases: get("aliases").value.split("\n").map((name) => name.trim()).filter(Boolean),
    active: get("service-active").checked });
};
get("provider-form").onsubmit = (event) => {
  event.preventDefault();
  void save({ action: "provider", id: Number(get("provider").value) || undefined,
    name: get("provider-name").value, active: get("provider-active").checked,
    services: [...get("eligibility").querySelectorAll("input:checked")].map((item) => Number(item.value)) });
};
get("confirm").onchange = () => { get("publish").disabled = !get("confirm").checked || !Object.values(data.checks).every(Boolean); };
get("publish").onclick = () => save({ action: "activate", confirm: get("confirm").checked });
get("add-closure").onclick = () => {
  const date = get("closure").value;
  if (date && !closures.includes(date) && closures.length < 366) { closures.push(date); closures.sort(); renderClosures(); }
};
get("service").onchange = renderService;
get("provider").onchange = renderProvider;
businessSelect.onchange = load;
for (const zone of ["UTC", ...Intl.supportedValuesOf("timeZone")]) get("timezone").append(new Option(zone));
for (const currency of Intl.supportedValuesOf("currency")) {
  if (new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits === 2) {
    get("currency").append(new Option(currency));
  }
}
try { await setupList(new URLSearchParams(location.search).get("business")); }
catch (error) { status.textContent = error.message; }
