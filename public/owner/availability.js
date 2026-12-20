const get = (id) => document.getElementById(id);
const labels = { mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday", sun: "Sunday" };
const kinds = { personal: "Personal appointment", blocked: "Blocked time", day_off: "Day off", holiday: "Holiday" };
const providerPermissions = ["edit_hours", "manage_blocks", "manage_leave", "approve_own_leave"];
const permissionKeys = () => state?.attendance ? [...providerPermissions, "manage_attendance"] : providerPermissions;
const customerPermissions = ["can_search_customers", "can_view_customer_contact"];
const tenant = get("tenant");
const providerSelect = get("provider");
const memberSelect = get("member");
let state;
let communications = false;
let loadVersion = 0;
let searchVersion = 0;
let saving = false;
const selectedProvider = () => state?.providers.find(({ id }) => String(id) === providerSelect.value);
const tenantPath = () => "/businesses/" + encodeURIComponent(tenant.value);

async function request(path, method = "GET", body) {
  const response = await fetch("/owner/api" + path, {
    method, ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  const result = (response.headers.get("Content-Type") || "").includes("application/json") ? await response.json() : {};
  if (!response.ok) throw Object.assign(new Error(result.error || "Request failed."), { status: response.status, result });
  return result;
}

function node(tag, text) {
  const result = document.createElement(tag);
  result.textContent = text;
  return result;
}

function options(select, list, getValue, getLabel, preferred) {
  select.replaceChildren(...list.map((item) => new Option(getLabel(item), getValue(item))));
  if (list.some((item) => String(getValue(item)) === preferred)) select.value = preferred;
}

function action(label, click) {
  const button = node("button", label);
  button.type = "button";
  button.onclick = click;
  return button;
}

function setMessage(text, conflicts = [], more = false) {
  get("message").textContent = text;
  const list = get("conflicts");
  list.replaceChildren(...conflicts.map((entry) => {
    const item = node("li", "");
    const link = node("a", entry.date ? `Booking #${entry.id} · ${entry.date} ${entry.time || ""}` : `Booking #${entry.id}`);
    const params = new URLSearchParams({ business: tenant.value });
    if (entry.date) params.set("date", entry.date);
    link.href = "/owner/?" + params;
    item.append(link, entry.needsReview ? " · Verify legacy appointment details" : "");
    return item;
  }));
  if (more) list.append(node("li", "Additional bookings may need review. Narrow the change and retry."));
  list.hidden = !list.children.length;
}

async function write(path, method, body) {
  if (saving) return;
  saving = true;
  const business = tenant.value;
  try {
    await request(path, method, body);
    if (tenant.value === business) {
      await load(false);
      setMessage("Saved.");
    }
  } catch (error) {
    if (tenant.value !== business) return;
    setMessage(error.status === 401 ? "Your session ended. Sign in from the calendar." : error.message,
      error.result?.conflicts, error.result?.more);
  } finally { saving = false; }
}

function change(payload) {
  const provider = selectedProvider();
  if (provider) return write(tenantPath() + "/schedules/" + provider.id, "POST", { ...payload, version: provider.availability.version });
}

function timeField(labelText, value, close = false) {
  const label = node("label", labelText);
  const input = document.createElement("input");
  input.type = "time";
  input.value = value === "24:00" ? "00:00" : value;
  input.required = true;
  label.append(input);
  if (close) label.title = "Use 00:00 for midnight at the end of the day.";
  return label;
}

function workingHours(provider) {
  const inherit = get("inherit");
  const rows = get("weekday-hours");
  const hours = provider.availability.hours ?? state.bookingHours ?? {};
  inherit.checked = provider.availability.hours === null;
  inherit.disabled = !provider.edit_hours;
  get("save-hours").hidden = !provider.edit_hours;
  rows.replaceChildren();
  for (const [day, label] of Object.entries(labels)) {
    const fieldset = node("fieldset", "");
    fieldset.dataset.day = day;
    fieldset.append(node("legend", label));
    const periods = node("div", "");
    const addPeriod = (start = "09:00", end = "17:00") => {
      const range = node("div", "");
      range.className = "availability-inputs";
      range.append(timeField("From", start), timeField("Until (00:00 = midnight)", end, true),
        action("Remove period", () => range.remove()));
      periods.append(range);
    };
    for (const [start, end] of hours[day] ?? []) addPeriod(start, end);
    fieldset.append(periods, action("Add period", () => addPeriod()));
    const sync = () => { fieldset.disabled = inherit.checked || !provider.edit_hours; };
    inherit.addEventListener("change", sync, { signal: hourListeners.signal });
    sync();
    rows.append(fieldset);
  }
}

let hourListeners = new AbortController();
function renderProvider() {
  const provider = selectedProvider();
  get("schedule").hidden = !provider;
  if (!provider) return;
  hourListeners.abort();
  hourListeners = new AbortController();
  workingHours(provider);
  const blocks = get("blocks");
  const sorted = [...provider.availability.blocks].sort((a, b) => a.start.localeCompare(b.start));
  blocks.replaceChildren(...sorted.map((block) => {
    const row = node("li", "");
    row.append(node("p", `${kinds[block.kind]} · ${block.start.replace("T", " ")} to ${block.end.replace("T", " ")} · ${block.status === "pending" ? "Awaiting approval" : "Applied"}`));
    if (state.owner && block.status === "pending") {
      row.append(action("Approve", () => change({ action: "approve", blockId: block.id })),
        action("Decline", () => change({ action: "reject", blockId: block.id })));
    }
    if (block.canRemove) row.append(action("Remove", () => change({ action: "remove", blockId: block.id })));
    return row;
  }));
  if (!sorted.length) blocks.append(node("li", "No blocked time or leave."));
  const choices = Object.keys(kinds).filter((kind) => ["day_off", "holiday"].includes(kind) ? provider.manage_leave : provider.manage_blocks);
  const blockKind = get("block-kind");
  options(blockKind, choices, (kind) => kind, (kind) => kinds[kind], blockKind.value);
  get("new-block").hidden = !choices.length;
  syncBlockTimes();
}

function syncBlockTimes() {
  const fullDay = ["day_off", "holiday"].includes(get("block-kind").value);
  for (const side of ["start", "end"]) {
    get(side + "-time-label").hidden = fullDay;
    get("block-" + side + "-time").required = !fullDay;
  }
}

function renderPermissions() {
  const member = state?.members?.find(({ account_id }) => account_id === memberSelect.value);
  get("permissions").hidden = !member;
  if (!member) return;
  for (const key of customerPermissions) get(key).checked = member[key];
  const provider = selectedProvider();
  get("provider-permissions").hidden = !provider;
  const grant = (state.grants ?? []).find((item) => item.account_id === member.account_id && item.provider_id === provider?.id);
  get("grant").checked = Boolean(grant);
  get("attendance-grant").hidden = !state.attendance;
  for (const key of permissionKeys()) get(key).checked = Boolean(grant?.[key]);
  syncGrant();
}

function syncGrant() {
  for (const key of permissionKeys()) get(key).disabled = !get("grant").checked;
  get("approve_own_leave").disabled ||= !get("manage_leave").checked;
  if (!get("manage_leave").checked) get("approve_own_leave").checked = false;
}

async function load(clearMessage = true) {
  const generation = ++loadVersion;
  searchVersion++;
  get("customer-results").replaceChildren();
  get("customer-query").value = "";
  if (clearMessage) setMessage("");
  try {
    const data = await request(tenantPath() + "/schedules");
    if (generation !== loadVersion) return;
    state = data;
    get("zone").textContent = data.timezone;
    options(providerSelect, data.providers, ({ id }) => id, ({ name }) => name, providerSelect.value);
    options(memberSelect, data.members ?? [], ({ account_id }) => account_id, ({ label }) => label, memberSelect.value);
    renderProvider();
    renderPermissions();
    get("customers").hidden = !state.canSearchCustomers;
    if (!data.providers.length && !data.canSearchCustomers) setMessage("No provider schedule has been assigned to your account.");
  } catch (error) {
    if (generation !== loadVersion) return;
    for (const section of ["schedule", "permissions", "customers"]) get(section).hidden = true;
    setMessage(error.status === 401 ? "Sign in from the calendar to manage availability." : "Availability is unavailable.");
  }
}

get("working-hours").onsubmit = (event) => {
  event.preventDefault();
  const hours = get("inherit").checked ? null : Object.fromEntries(
    [...get("weekday-hours").querySelectorAll("fieldset")].map((field) => [field.dataset.day,
      [...field.querySelectorAll(".availability-inputs")].map((range) => {
        const [start, end] = range.querySelectorAll("input");
        return [start.value, end.value === "00:00" ? "24:00" : end.value];
      })])
  );
  void change({ action: "hours", hours });
};
get("new-block").onsubmit = (event) => {
  event.preventDefault();
  const kind = get("block-kind").value;
  const fullDay = ["day_off", "holiday"].includes(kind);
  const start = get("block-start-date").value + "T" + (fullDay ? "00:00" : get("block-start-time").value);
  const endDate = get("block-end-date").value;
  const end = fullDay ? new Date(Date.parse(endDate) + 86400000).toISOString().slice(0, 10) + "T00:00" :
    endDate + "T" + get("block-end-time").value;
  void change({ action: "add", kind, start, end });
};
get("customer-permissions").onsubmit = (event) => {
  event.preventDefault();
  void write(tenantPath() + "/staff/" + memberSelect.value + "/permissions", "PUT",
    Object.fromEntries(customerPermissions.map((key) => [key, get(key).checked])));
};
get("provider-permissions").onsubmit = (event) => {
  event.preventDefault();
  const provider = selectedProvider();
  if (!provider) return;
  void write(tenantPath() + "/staff/" + memberSelect.value + "/permissions", "PUT",
    { providerId: provider.id, grant: get("grant").checked, ...Object.fromEntries(permissionKeys().map((key) => [key, get(key).checked])) });
};
get("customer-search").onsubmit = async (event) => {
  event.preventDefault();
  const version = ++searchVersion;
  const results = get("customer-results");
  results.replaceChildren();
  const query = get("customer-query").value;
  try {
    const { customers } = await request(tenantPath() + "/customers/search", "POST", { query });
    if (version !== searchVersion) return;
    results.replaceChildren(...customers.map((item) => {
      const row = node("li", [item.name, item.phone].filter(Boolean).join(" · "));
      if (state.owner && communications) {
        const link = node("a", " · Communication preferences");
        link.href = "/owner/communication.html?" + new URLSearchParams({ business: tenant.value, customer: item.id });
        row.append(link);
      }
      return row;
    }));
    if (!customers.length) results.append(node("li", "No matching customers."));
  } catch { if (version === searchVersion) setMessage("Customer search is unavailable."); }
};
tenant.onchange = () => {
  state = undefined;
  for (const section of ["schedule", "permissions", "customers"]) get(section).hidden = true;
  void load();
};
providerSelect.onchange = () => { setMessage(""); renderProvider(); renderPermissions(); };
memberSelect.onchange = renderPermissions;
get("block-kind").onchange = syncBlockTimes;
get("grant").onchange = syncGrant;
get("manage_leave").onchange = syncGrant;

try {
  const { businesses, communications: enabled } = await request("/businesses");
  communications = Boolean(enabled);
  options(tenant, businesses, ({ slug }) => slug, ({ name }) => name, new URLSearchParams(location.search).get("business"));
  if (tenant.value) await load();
  else setMessage("No business access has been granted to this account.");
} catch { setMessage("Sign in from the calendar to manage availability."); }
