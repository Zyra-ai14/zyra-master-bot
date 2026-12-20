(function () {
  const scriptTag = document.currentScript;
  const businessSlug = scriptTag.getAttribute("data-slug");

  if (!businessSlug) {
    console.error("Zyra widget error: Missing data-slug attribute.");
    return;
  }

  const theme = { dark: "#18332f", accent: "#106451", text: "#263e39", soft: "#edf4ef", line: "#cfddd4" };
  const chatUrl = new URL("/chat", scriptTag.src);
  const sessionId = crypto.randomUUID();
  let confirmationToken;
  let sending = false;

  // Create widget container
  const container = document.createElement("div");
  container.style.position = "fixed";
  container.style.bottom = "20px";
  container.style.right = "20px";
  container.style.width = "min(390px, calc(100vw - 40px))";
  container.style.height = "min(500px, calc(100dvh - 40px))";
  container.id = "zyra-chat-" + sessionId;
  container.setAttribute("role", "region");
  container.setAttribute("aria-label", "Business chat");
  container.style.background = "#ffffff";
  container.style.borderRadius = "22px";
  container.style.border = "1px solid " + theme.line;
  container.style.boxShadow = "0 10px 40px rgba(0,0,0,0.15)";
  container.style.display = "flex";
  container.style.flexDirection = "column";
  container.style.fontFamily = "system-ui, -apple-system, sans-serif";
  container.style.color = theme.text;
  container.style.overflow = "hidden";
  container.style.zIndex = "9999";

  // Header
  const header = document.createElement("div");
  header.style.padding = "16px";
  header.style.background = theme.dark;
  header.style.gap = "12px";
  header.style.color = "#fff";
  header.style.fontWeight = "bold";
  header.style.display = "flex";
  header.style.alignItems = "center";
  header.style.justifyContent = "space-between";
  const title = document.createElement("span");
  title.innerText = "Business assistant";
  title.style.overflowWrap = "anywhere";
  header.appendChild(title);
  const close = document.createElement("button");
  close.type = "button";
  close.innerText = "Close";
  close.setAttribute("aria-label", "Close business chat");
  close.style.minHeight = "44px";
  close.style.padding = "0 12px";
  close.style.border = "1px solid #a2b9ad";
  close.style.borderRadius = "11px";
  close.style.background = "transparent";
  close.style.color = "#fff";
  header.appendChild(close);
  container.appendChild(header);

  // Messages area
  const messages = document.createElement("div");
  messages.setAttribute("role", "log");
  messages.setAttribute("aria-label", "Chat messages");
  messages.style.flex = "1";
  messages.style.padding = "16px";
  messages.style.lineHeight = "1.5";
  messages.style.overflowY = "auto";
  messages.style.fontSize = "14px";
  container.appendChild(messages);

  const suggestions = document.createElement("div");
  suggestions.setAttribute("aria-label", "Suggested questions");
  suggestions.style.display = "flex";
  suggestions.style.flexWrap = "wrap";
  suggestions.style.gap = "6px";
  suggestions.style.padding = "0 12px 8px";
  container.appendChild(suggestions);

  // Input area
  const inputContainer = document.createElement("div");
  inputContainer.style.display = "flex";
  inputContainer.style.borderTop = "1px solid " + theme.line;
  inputContainer.style.gap = "6px";
  inputContainer.style.padding = "8px";
  const feedback = document.createElement("p");
  feedback.setAttribute("role", "status");
  feedback.style.margin = "0";
  feedback.style.padding = "0 12px";
  feedback.style.fontSize = "13px";
  feedback.style.display = "none";
  container.appendChild(feedback);

  const input = document.createElement("input");
  input.type = "text";
  input.maxLength = 3000;
  input.setAttribute("aria-label", "Write a message");
  input.style.minWidth = "0";
  input.placeholder = "Type your message...";
  input.style.flex = "1";
  input.style.padding = "10px";
  input.style.border = "1px solid " + theme.line;
  input.style.borderRadius = "11px";

  const button = document.createElement("button");
  button.innerText = "Send";
  button.type = "button";
  button.style.minHeight = "44px";
  button.style.padding = "10px 16px";
  button.style.border = "none";
  button.style.cursor = "pointer";
  button.style.background = theme.accent;
  button.style.borderRadius = "11px";
  button.style.color = "#fff";

  for (const question of ["What are your opening hours?", "What services do you offer?"]) {
    const suggestion = document.createElement("button");
    suggestion.type = "button";
    suggestion.innerText = question;
    suggestion.style.minHeight = "44px";
    suggestion.style.border = "1px solid " + theme.line;
    suggestion.style.color = theme.text;
    suggestion.style.padding = "4px 10px";
    suggestion.style.borderRadius = "12px";
    suggestion.style.background = "#fff";
    suggestion.addEventListener("click", () => {
      input.value = question;
      input.focus();
    });
    suggestions.appendChild(suggestion);
  }
  inputContainer.appendChild(input);
  inputContainer.appendChild(button);
  container.appendChild(inputContainer);

  document.body.appendChild(container);
  const launcher = document.createElement("button");
  launcher.type = "button";
  launcher.innerText = "Open chat";
  launcher.setAttribute("aria-controls", container.id);
  launcher.setAttribute("aria-expanded", "true");
  launcher.style.position = "fixed";
  launcher.style.bottom = "20px";
  launcher.style.right = "20px";
  launcher.style.minHeight = "44px";
  launcher.style.padding = "8px 16px";
  launcher.style.borderRadius = "20px";
  launcher.style.background = theme.dark;
  launcher.style.color = "#fff";
  launcher.style.border = "1px solid " + theme.dark;
  launcher.style.zIndex = "9999";
  launcher.style.display = "none";
  document.body.appendChild(launcher);

  function toggleChat(open) {
    container.style.display = open ? "flex" : "none";
    launcher.style.display = open ? "none" : "block";
    launcher.setAttribute("aria-expanded", String(open));
    (open ? input : launcher).focus();
  }
  close.addEventListener("click", () => toggleChat(false));
  launcher.addEventListener("click", () => toggleChat(true));
  container.addEventListener("keydown", (event) => {
    if (event.key === "Escape") toggleChat(false);
  });

  function addMessage(text, isUser = false) {
    const msg = document.createElement("div");
    msg.style.marginBottom = "8px";
    msg.style.padding = "8px 12px";
    msg.style.borderRadius = "12px";
    msg.style.maxWidth = "80%";
    msg.style.fontSize = "14px";
    msg.style.overflowWrap = "anywhere";
    msg.style.whiteSpace = "pre-wrap";

    if (isUser) {
      msg.style.background = theme.accent;
      msg.style.color = "#fff";
      msg.style.alignSelf = "flex-end";
    } else {
      msg.style.background = theme.soft;
      msg.style.color = "#000";
      msg.style.alignSelf = "flex-start";
    }

    msg.innerText = text;
    messages.appendChild(msg);
    messages.scrollTop = messages.scrollHeight;
  }

  const openFollowUp = document.createElement("button");
  openFollowUp.type = "button";
  openFollowUp.innerText = "Request a human follow-up";
  openFollowUp.style.display = "none";
  openFollowUp.style.minHeight = "44px";
  openFollowUp.style.margin = "0 12px 8px";
  container.appendChild(openFollowUp);
  const followUpForm = document.createElement("form");
  followUpForm.id = container.id + "-follow-up";
  openFollowUp.setAttribute("aria-controls", followUpForm.id);
  openFollowUp.setAttribute("aria-expanded", "false");
  followUpForm.style.display = "none";
  followUpForm.style.padding = "0 12px 10px";
  followUpForm.style.overflowY = "auto";
  followUpForm.style.maxHeight = "45%";
  container.appendChild(followUpForm);
  function followUpField(text, tag, type) {
    const label = document.createElement("label");
    label.innerText = text;
    label.style.display = "block";
    const field = document.createElement(tag);
    if (type) field.type = type;
    field.required = true;
    field.style.font = "inherit";
    if (type !== "checkbox") {
      field.style.display = "block";
      field.style.boxSizing = "border-box";
      field.style.width = "100%";
      field.style.minHeight = "44px";
    }
    label.appendChild(field);
    followUpForm.appendChild(label);
    return field;
  }
  const followUpEmail = followUpField("Email address ", "input", "email");
  const followUpSummary = followUpField("Brief enquiry (leave out private booking references or sensitive information) ", "textarea");
  followUpSummary.maxLength = 400;
  const followUpConsent = followUpField("I agree to share these details so this business can reply. ", "input", "checkbox");
  const followUpSend = document.createElement("button");
  followUpSend.type = "submit";
  followUpSend.innerText = "Submit follow-up request";
  followUpSend.style.minHeight = "44px";
  followUpSend.style.minHeight = "44px";
  followUpForm.appendChild(followUpSend);
  let notice;
  let requestId;
  openFollowUp.addEventListener("click", () => {
    const open = followUpForm.style.display !== "block";
    followUpForm.style.display = open ? "block" : "none";
    openFollowUp.setAttribute("aria-expanded", String(open));
    if (open) followUpEmail.focus();
  });
  followUpForm.addEventListener("input", () => { requestId = undefined; });
  followUpForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (sending || !notice) return;
    sending = true;
    followUpSend.disabled = true;
    requestId ??= crypto.randomUUID();
    try {
      const response = await fetch(chatUrl, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessSlug, sessionId, followUp: { requestId, notice, consent: followUpConsent.checked,
          email: followUpEmail.value, summary: followUpSummary.value.replace(/\s+/g, " ").trim() } }) });
      const result = await response.json();
      addMessage(typeof result.reply === "string" ? result.reply : "Follow-up is unavailable. Please try again.", false);
      if (response.ok) {
        followUpForm.reset();
        followUpForm.style.display = "none";
        openFollowUp.setAttribute("aria-expanded", "false");
        openFollowUp.focus();
        requestId = undefined;
      }
    } catch {
      addMessage("I couldn’t verify that the request arrived. You can try again.", false);
    } finally {
      sending = false;
      followUpSend.disabled = false;
    }
  });

  async function sendMessage() {
    const text = input.value.trim();
    if (!text || sending) return;
    sending = true;
    suggestions.style.display = "none";
    button.disabled = true;
    feedback.innerText = "Waiting for a reply…";
    feedback.style.display = "block";
    addMessage(text, true);
    input.value = "";

    try {
      const response = await fetch(
        chatUrl,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            businessSlug,
            widget: true,
            sessionId,
            confirmationToken,
            message: text,
          }),
        }
      );

      const data = await response.json();
      if (response.ok) {
        confirmationToken = data.confirmationToken;
        notice = typeof data.followUpNotice === "string" ? data.followUpNotice : undefined;
        openFollowUp.style.display = notice ? "block" : "none";
        if (!notice) {
          followUpForm.style.display = "none";
          openFollowUp.setAttribute("aria-expanded", "false");
        }
      }
      if (typeof data.brand?.name === "string" && data.brand.name) {
        title.innerText = data.brand.name;
        container.setAttribute("aria-label", data.brand.name + " chat");
      }
      if (/^#[0-9a-f]{6}$/i.test(data.brand?.accent || "")) header.style.borderBottom = "4px solid " + data.brand.accent;
      addMessage(typeof data.reply === "string" ? data.reply : "Chat is temporarily unavailable. Please try again.", false);
    } catch (error) {
      addMessage("I couldn’t get a reply. Check your connection and try again.", false);
    } finally {
      sending = false;
      button.disabled = false;
      feedback.innerText = "";
      feedback.style.display = "none";
    }
  }

  addMessage("Hi! I can help with appointments, services and opening hours.");
  button.addEventListener("click", sendMessage);
  input.addEventListener("keypress", function (e) {
    if (e.key === "Enter") sendMessage();
  });
})();
