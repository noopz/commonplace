import { test } from "node:test";
import assert from "node:assert/strict";
import { ago } from "./status.ts";

test("ago: the largest whole unit, and no crash on a time it cannot read", () => {
  const now = Date.parse("2030-01-10T12:00:00Z");
  assert.equal(ago("2030-01-10T11:59:40Z", now), "just now");
  assert.equal(ago("2030-01-10T11:59:00Z", now), "1 minute ago");
  assert.equal(ago("2030-01-10T09:00:00Z", now), "3 hours ago");
  assert.equal(ago("2030-01-08T09:00:00Z", now), "2 days ago");
  assert.equal(ago("fixture", now), "at an unknown time");
});
