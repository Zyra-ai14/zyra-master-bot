import { normalizeTimeInput } from "./booking-dates.js";

export const scheduleDays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
export const emptySchedule = () => ({ hours: null, blocks: [], version: 0 });
const validTime = (value) => typeof value === "string" && Boolean(value) && normalizeTimeInput(value) === value;

export function validScheduleHours(hours) {
  if (hours === null) return true;
  if (!hours || typeof hours !== "object" || Array.isArray(hours) ||
      Object.keys(hours).some((day) => !scheduleDays.includes(day))) return false;
  return Object.values(hours).every((windows) => Array.isArray(windows) && windows.length <= 12 &&
    windows.every((pair) => Array.isArray(pair) && pair.length === 2 &&
      validTime(pair[0]) && (validTime(pair[1]) || pair[1] === "24:00") && pair[0] < pair[1]));
}

export function approvedBlocks(schedule) {
  return (schedule?.blocks ?? []).filter(({ status }) => status === "approved");
}
