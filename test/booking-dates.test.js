import assert from "node:assert/strict";
import { test } from "node:test";
import { extractDateFromText, normalizeTimeInput, resolveRelativeDateToIso } from "../booking-dates.js";

test("resolves relative dates using the business's local day and ISO week", () => {
  const instant = new Date("2027-01-04T00:30Z");
  assert.equal(resolveRelativeDateToIso("today", "America/New_York", "en-US", instant), "2027-01-03");
  assert.equal(resolveRelativeDateToIso("today", "Europe/London", "en-GB", instant), "2027-01-04");
  assert.equal(resolveRelativeDateToIso("next Monday", "Europe/London", "en-GB", instant), "2027-01-11");
  assert.equal(resolveRelativeDateToIso("next Monday", "America/New_York", "en-US", instant), "2027-01-04");
});

test("validates locale-specific numeric and written dates, and strict time formats", () => {
  assert.equal(resolveRelativeDateToIso("02/03/2027", "UTC", "en-GB"), "2027-03-02");
  assert.equal(resolveRelativeDateToIso("02/03/2027", "UTC", "en-US"), "2027-02-03");
  assert.equal(resolveRelativeDateToIso("31/02/2027", "UTC", "en-GB"), null);
  const text = extractDateFromText("Please book for the 12th of April 2027 at 13:00.");
  assert.equal(resolveRelativeDateToIso(text, "UTC", "en-GB"), "2027-04-12");
  assert.equal(normalizeTimeInput("12am"), "00:00");
  assert.equal(normalizeTimeInput("12pm"), "12:00");
  assert.equal(normalizeTimeInput("1735"), "17:35");
  for (const value of ["24:00", "14pm", "9:60", "0am"]) assert.equal(normalizeTimeInput(value), null);
});

test("resolves a written date with its weekday and rejects a conflicting weekday", () => {
  const now = new Date("2026-12-19T13:21Z");
  assert.equal(resolveRelativeDateToIso("Monday, 4 January 2027", "America/New_York", "en-US", now), "2027-01-04");
  assert.equal(resolveRelativeDateToIso("Tuesday, 4 January 2027", "America/New_York", "en-US", now), null);
});
