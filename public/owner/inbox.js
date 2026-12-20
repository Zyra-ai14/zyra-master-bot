const get = (id) => document.getElementById(id);
const select = get("business");
const status = get("status");
let generation = 0;
const path = () => "/businesses/" + encodeURIComponent(select.value) + "/follow-up";
function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}
async function api(route, method = "GET", body) {
  const response = await fetch("/owner/api" + route, { method,
    ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) });
  if (!response.ok) throw new Error(response.status === 401 ? "Sign in from the calendar." : "The inbox action is unavailable.");
  return response.status === 204 ? null : response.json();
}
async function load() {
  const token = ++generation;
  get("controls").hidden = true;
  get("results").hidden = true;
  get("requests").replaceChildren();
  status.textContent = "Loading inbox…";
  try {
    const { accepting, requests } = await api(path());
    if (token !== generation) return;
    get("accepting").checked = accepting;
    get("requests").replaceChildren(...requests.map((request) => {
      const item = element("li", "");
      const content = element("div", "");
      content.append(element("strong", request.summary), element("p", request.email),
        element("p", "Expires " + new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(request.expires_at))));
      const close = element("button", "Close request");
      close.type = "button";
      close.onclick = async () => {
        close.disabled = true;
        try {
          await api(path() + "/" + encodeURIComponent(request.request_id) + "/resolve", "POST");
          if (token === generation) { await load(); status.textContent = "Request closed."; }
        } catch (error) { if (token === generation) status.textContent = error.message; }
        finally { close.disabled = false; }
      };
      item.append(content, close);
      return item;
    }));
    get("controls").hidden = false;
    get("results").hidden = false;
    status.textContent = requests.length ? "" : "There are no open requests.";
  } catch (error) { if (token === generation) status.textContent = error.message; }
}
get("save").onclick = async () => {
  const token = generation;
  get("save").disabled = true;
  try {
    await api(path(), "PUT", { accepting: get("accepting").checked });
    if (token === generation) { await load(); status.textContent = "Inbox setting saved."; }
  } catch { if (token === generation) status.textContent = "Publish Front desk knowledge before enabling the inbox."; }
  finally { get("save").disabled = false; }
};
select.onchange = load;
try {
  const { businesses, humanFollowUp } = await api("/businesses");
  if (!humanFollowUp) throw new Error("The follow-up inbox is disabled.");
  const owners = businesses.filter(({ role }) => role === "owner");
  select.replaceChildren(...owners.map(({ name, slug }) => new Option(name, slug)));
  const preferred = new URLSearchParams(location.search).get("business");
  if (owners.some(({ slug }) => slug === preferred)) select.value = preferred;
  if (select.value) await load();
  else status.textContent = "Owner access is required to view requests.";
} catch (error) { status.textContent = error.message; }
