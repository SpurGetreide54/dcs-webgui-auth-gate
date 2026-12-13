// update channels: reads the signed channel record and decides which
// version a gate on a given channel is offered, no db, no network
// see docs/Why.md#why-do-update-channels-use-a-signed-record-instead-of-the-version-suffix

const { isVersionGreater, isValidVersion } = require("./versionCompare");

// section: constants

// the tiers, least mature first, a channel also takes every tier after it
const CHANNELS = ["alpha", "beta", "stable"];
// the fixed release tag and asset name the record is published under
const CHANNELS_TAG = "channels";
const CHANNELS_ASSET = "channels.json";

// section: reading the record

// checks the shape of a verified record, returns its sequence, the
// usable pointers and a warning per pointer that was dropped
function cleanRecord(record) {
  // case: not an object at all
  if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("The channel record is not an object.");
  if (!Number.isInteger(record.sequence) || record.sequence < 1) throw new Error("The channel record has no valid sequence.");
  if (!record.channels || typeof record.channels !== "object" || Array.isArray(record.channels)) {
    throw new Error("The channel record has no channels.");
  }
  const channels = {};
  const warnings = [];
  for (const tier of CHANNELS) {
    const pointer = record.channels[tier];
    // case: this tier has no pointer, which is allowed
    if (pointer === undefined || pointer === null) continue;
    // case: the pointer is not a version, it is dropped
    if (typeof pointer !== "string" || !isValidVersion(pointer)) {
      warnings.push(`The ${tier} pointer "${pointer}" is not a version and is ignored.`);
      continue;
    }
    channels[tier] = pointer;
  }
  return { sequence: record.sequence, channels, warnings };
}

// section: choosing a channel

// the most mature tier that has a pointer, alpha when none has
function automaticChannel(channels) {
  for (const tier of [...CHANNELS].reverse()) {
    if (channels[tier]) return tier;
  }
  return "alpha";
}

// turns the stored setting into the channel to follow
// an empty or unknown setting means automatic
function resolveChannel(setting, channels) {
  // case: an explicit, known channel
  if (CHANNELS.includes(setting)) return { channel: setting, automatic: false, unknown: false };
  // case: no setting, or one that names no channel
  return { channel: automaticChannel(channels), automatic: true, unknown: Boolean(setting) };
}

// the newest pointer among a channel's own tier and every more mature
// one, or null when none of them is set
function pickOffer(channels, channel) {
  const from = CHANNELS.indexOf(channel);
  let best = null;
  for (const tier of CHANNELS.slice(from)) {
    const version = channels[tier];
    if (!version) continue;
    if (!best || isVersionGreater(version, best.version)) best = { version, tier };
  }
  return best;
}

module.exports = {
  CHANNELS,
  CHANNELS_TAG,
  CHANNELS_ASSET,
  cleanRecord,
  automaticChannel,
  resolveChannel,
  pickOffer,
};
