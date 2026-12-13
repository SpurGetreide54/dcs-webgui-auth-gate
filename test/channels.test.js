const test = require("node:test");
const assert = require("node:assert/strict");
const channels = require("../src/channels");
const { isValidVersion } = require("../src/versionCompare");

const POINTERS = { alpha: "1.7.2-alpha", beta: "1.7.1-alpha", stable: "1.6.0-alpha" };

test("isValidVersion accepts a version and refuses anything else", () => {
  assert.equal(isValidVersion("1.6.1-alpha"), true);
  assert.equal(isValidVersion("2.0.0"), true);
  assert.equal(isValidVersion("latest"), false);
  assert.equal(isValidVersion("1.6"), false);
});

test("cleanRecord returns the pointers and the sequence", () => {
  const result = channels.cleanRecord({ sequence: 7, signed_at: "x", channels: POINTERS });
  assert.equal(result.sequence, 7);
  assert.deepEqual(result.channels, POINTERS);
  assert.deepEqual(result.warnings, []);
});

test("cleanRecord allows a tier with no pointer", () => {
  const result = channels.cleanRecord({ sequence: 1, channels: { alpha: "1.6.1-alpha" } });
  assert.deepEqual(result.channels, { alpha: "1.6.1-alpha" });
});

test("cleanRecord drops a pointer that is not a version and says so", () => {
  const result = channels.cleanRecord({ sequence: 1, channels: { alpha: "1.6.1-alpha", beta: "newest" } });
  assert.deepEqual(result.channels, { alpha: "1.6.1-alpha" });
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /beta/);
});

test("cleanRecord ignores a tier it does not know", () => {
  const result = channels.cleanRecord({ sequence: 1, channels: { alpha: "1.6.1-alpha", nightly: "9.9.9" } });
  assert.deepEqual(result.channels, { alpha: "1.6.1-alpha" });
});

test("cleanRecord refuses a record without a usable sequence or channels", () => {
  assert.throws(() => channels.cleanRecord(null), /not an object/);
  assert.throws(() => channels.cleanRecord([]), /not an object/);
  assert.throws(() => channels.cleanRecord({ channels: POINTERS }), /sequence/);
  assert.throws(() => channels.cleanRecord({ sequence: 0, channels: POINTERS }), /sequence/);
  assert.throws(() => channels.cleanRecord({ sequence: 1.5, channels: POINTERS }), /sequence/);
  assert.throws(() => channels.cleanRecord({ sequence: 1 }), /channels/);
});

test("automaticChannel is the most mature tier that has a pointer", () => {
  assert.equal(channels.automaticChannel({ alpha: "1.6.1-alpha" }), "alpha");
  assert.equal(channels.automaticChannel({ alpha: "1.6.1-alpha", beta: "1.6.1-alpha" }), "beta");
  assert.equal(channels.automaticChannel(POINTERS), "stable");
  assert.equal(channels.automaticChannel({}), "alpha");
});

test("resolveChannel keeps an explicit channel and falls back to automatic", () => {
  assert.deepEqual(channels.resolveChannel("beta", POINTERS), { channel: "beta", automatic: false, unknown: false });
  assert.deepEqual(channels.resolveChannel("", POINTERS), { channel: "stable", automatic: true, unknown: false });
  assert.deepEqual(channels.resolveChannel(null, POINTERS), { channel: "stable", automatic: true, unknown: false });
  assert.deepEqual(channels.resolveChannel("nightly", POINTERS), { channel: "stable", automatic: true, unknown: true });
});

test("pickOffer: alpha sees all three tiers and takes the newest", () => {
  assert.deepEqual(channels.pickOffer(POINTERS, "alpha"), { version: "1.7.2-alpha", tier: "alpha" });
});

test("pickOffer: beta ignores a newer alpha pointer", () => {
  assert.deepEqual(channels.pickOffer(POINTERS, "beta"), { version: "1.7.1-alpha", tier: "beta" });
});

test("pickOffer: stable sees only the stable pointer", () => {
  assert.deepEqual(channels.pickOffer(POINTERS, "stable"), { version: "1.6.0-alpha", tier: "stable" });
});

test("pickOffer: a beta channel takes a stable pointer that is newer than the beta one", () => {
  const pointers = { alpha: "1.8.1-alpha", beta: "1.8.0-alpha", stable: "1.8.0" };
  assert.deepEqual(channels.pickOffer(pointers, "beta"), { version: "1.8.0", tier: "stable" });
});

test("pickOffer is null when the channel and every tier above it have no pointer", () => {
  assert.equal(channels.pickOffer({ alpha: "1.6.1-alpha" }, "beta"), null);
  assert.equal(channels.pickOffer({}, "alpha"), null);
});
