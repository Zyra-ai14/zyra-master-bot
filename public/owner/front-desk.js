const get = (id) => document.getElementById(id);
const form = get("knowledge");
const select = get("business");
const list = get("faq-list");
let revision;
let generation = 0;
let saving = false;

function node(tag, text) {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}

function field(labelText, type, value, max, required = false) {
  const label = node("label", labelText);
  const input = document.createElement(type);
  input.value = value;
  input.maxLength = max;
  input.required = required;
  if (type === "textarea") input.rows = 3;
  label.append(input);
  return label;
}

function addFaq({ question = "", aliases = [], answer = "" } = {}) {
  if (list.children.length >= 30) return;
  const row = document.createElement("fieldset");
  row.append(node("legend", "Question"), field("Customer question", "input", question, 150, true),
    field("Alternate phrasings", "textarea", aliases.join("\n"), 754),
    field("Published answer", "textarea", answer, 600, true));
  const remove = node("button", "Remove question");
  remove.type = "button";
  remove.onclick = () => { row.remove(); get("add-faq").disabled = false; };
  row.append(remove);
  list.append(row);
  get("add-faq").disabled = list.children.length >= 30;
}

async function api(path, options) {
  const response = await fetch("/owner/api" + path, options);
  if (!response.ok) {
    const body = response.headers.get("content-type")?.includes("application/json") ? await response.json() : {};
    const fallback = response.status === 401 ? "Sign in from the calendar to edit front desk knowledge." :
      response.status === 413 ? "The knowledge is too large. Shorten a few answers and try again." : "Front desk knowledge is unavailable.";
    throw new Error(body.error || fallback);
  }
  return response.json();
}

const path = () => `/businesses/${encodeURIComponent(select.value)}/front-desk`;

async function load() {
  const request = ++generation;
  form.hidden = true;
  get("status").textContent = "";
  list.replaceChildren();
  get("add-faq").disabled = false;
  try {
    const settings = await api(path());
    if (request !== generation) return;
    revision = settings.version;
    get("enabled").checked = settings.enabled;
    get("public-email").value = settings.public_email;
    get("public-phone").value = settings.public_phone;
    settings.faqs.forEach(addFaq);
    form.hidden = false;
  } catch (error) {
    if (request === generation) get("status").textContent = error.message;
  }
}

select.onchange = load;
get("add-faq").onclick = () => {
  addFaq();
  list.lastElementChild?.querySelector("input")?.focus();
};
form.onsubmit = async (event) => {
  event.preventDefault();
  if (saving) return;
  saving = true;
  get("save").disabled = true;
  const request = generation;
  const faqs = [...list.children].map((row) => {
    const [question, aliases, answer] = row.querySelectorAll("input, textarea");
    return { question: question.value, answer: answer.value, aliases: aliases.value.split("\n").map((line) => line.trim()).filter(Boolean) };
  });
  try {
    const saved = await api(path(), { method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        faqs, version: revision, enabled: get("enabled").checked,
        public_email: get("public-email").value, public_phone: get("public-phone").value,
      }) });
    if (request === generation) {
      revision = saved.version;
      get("status").textContent = "Saved.";
    }
  } catch (error) {
    if (request === generation) get("status").textContent = error.message;
  } finally {
    saving = false;
    get("save").disabled = false;
  }
};

try {
  const { businesses, frontDesk } = await api("/businesses");
  const owners = businesses.filter(({ role }) => role === "owner");
  if (frontDesk && owners.length) {
    select.replaceChildren(...owners.map(({ slug, name }) => new Option(name, slug)));
    const chosen = new URLSearchParams(location.search).get("business");
    if (owners.some(({ slug }) => slug === chosen)) select.value = chosen;
    await load();
  } else get("status").textContent = "No front desk editing access has been granted.";
} catch (error) {
  get("status").textContent = error.message;
}
