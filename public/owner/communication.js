const get = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const business = params.get("business");
const customer = params.get("customer");
const path = `/owner/api/businesses/${encodeURIComponent(business)}/customers/${encodeURIComponent(customer)}/communication`;
get("back").href = "/owner/availability.html?" + new URLSearchParams({ business });

function syncFields() {
  const allow = get("decision").value === "allow";
  const marketing = allow && get("purpose").value === "marketing";
  get("destination").required = allow;
  get("evidence-fields").hidden = !marketing;
  for (const field of ["explicit", "evidence", "notice"]) get(field).required = marketing;
}

async function request(method = "GET", payload) {
  const response = await fetch(path, { method,
    ...(payload ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) } : {}) });
  if (!response.ok) {
    const body = response.headers.get("content-type")?.includes("application/json") ? await response.json() : {};
    throw new Error(body.error || (response.status === 401 ? "Sign in again from the calendar." : "Customer preferences are unavailable."));
  }
  return response.status === 204 ? null : response.json();
}

async function load() {
  const { preferences, upcoming, business_name: businessName, timezone } = await request();
  const time = upcoming && new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium", timeStyle: "short", timeZone: timezone || "UTC",
  }).format(new Date(upcoming.starts_at));
  get("reminder").textContent = upcoming
    ? `Reminder from ${businessName}: your ${upcoming.service} appointment is on ${time} (${timezone || "UTC"}).`
    : "No upcoming appointment with a confirmed time.";
  const channels = preferences.filter((item) => item.purpose === "appointment" && item.decision === "allow")
    .map((item) => item.channel.toUpperCase());
  get("reminder-channels").textContent = upcoming && channels.length
    ? "Appointment updates are allowed in the recorded preferences for " + channels.join(" and ") + ". Preview only."
    : "No reminder is scheduled or will be sent.";
  get("recorded").replaceChildren(...preferences.map((item) => {
    const row = document.createElement("li");
    row.textContent = [item.channel.toUpperCase(), item.purpose === "marketing" ? "Marketing" : "Appointment updates",
      item.decision === "allow" ? "Allowed" : "Opted out", item.destination].filter(Boolean).join(" · ");
    return row;
  }));
  get("preferences").hidden = false;
}

get("decision").onchange = syncFields;
get("purpose").onchange = syncFields;
get("record").onsubmit = async (event) => {
  event.preventDefault();
  get("save").disabled = true;
  try {
    await request("POST", {
      channel: get("channel").value, purpose: get("purpose").value, decision: get("decision").value,
      source: get("source").value, destination: get("destination").value,
      explicitConsent: get("explicit").checked, evidence: get("evidence").value, noticeVersion: get("notice").value,
    });
    event.target.reset();
    syncFields();
    await load();
    get("status").textContent = "Preference recorded.";
  } catch (error) { get("status").textContent = error.message; }
  finally { get("save").disabled = false; }
};
syncFields();
try {
  if (!business || !/^\d+$/.test(customer || "")) throw new Error("Choose a customer from the dashboard.");
  await load();
} catch (error) { get("status").textContent = error.message; }
