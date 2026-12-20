import assert from "node:assert/strict";
import { test } from "node:test";
import {
  communicationWindow, defaultCommunicationSettings, renderCommunication, validateCommunicationSettings,
} from "../communication-engine.js";

test("communication windows follow local daylight-saving changes and handle skipped hours", () => {
  assert.equal(communicationWindow(Date.parse("2027-03-28T06:00Z"), "Europe/London", 9, 19),
    Date.parse("2027-03-28T08:00Z"));
  assert.equal(communicationWindow(Date.parse("2027-03-28T00:45Z"), "Europe/London", 1, 4),
    Date.parse("2027-03-28T01:00Z"));
  assert.equal(communicationWindow(Date.parse("2027-10-31T18:00Z"), "Europe/London", 9, 18),
    Date.parse("2027-11-01T09:00Z"));
});

test("operational messages use restricted templates and marketing accepts only supported tokens", () => {
  const settings = defaultCommunicationSettings();
  settings.rules.confirmation.template = "Buy something";
  const valid = validateCommunicationSettings(settings);
  const content = renderCommunication({ kind: "confirmation", name: "Example", service: "Assessment",
    booking_starts_at: new Date("2027-04-01T09:00Z"), timezone: "Europe/London" }, valid.rules.confirmation);
  assert.match(content, /confirmed/);
  assert.doesNotMatch(content, /Buy something/);
  settings.rules.campaign.template = "{unknown}";
  assert.equal(validateCommunicationSettings(settings), undefined);
});
