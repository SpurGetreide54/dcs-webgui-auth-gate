// the type of a mod as a user knows it (aircraft, tech, terrain), read from the place it goes to
// the gate renders it on the review page and the page script reuses the same function
// see docs/Why.md#why-does-the-review-page-show-a-mod-type-and-not-a-package-kind

// section: the type of a path

// the type of the mod folder at a path in the server folder, such as Mods/tech/Name is tech
// a function declaration with no outside names, the page script is built from its source text
function typeOfPath(destination) {
  var parts = String(destination || "").split("/").filter(Boolean);
  var root = (parts[0] || "").toLowerCase();
  // case: a livery sits under Liveries/<unit>
  if (root === "liveries") return "livery";
  // case: a mod sits under Mods/<group> or CoreMods/<group>, the group is its type
  if ((root === "mods" || root === "coremods") && parts.length >= 2) {
    var group = parts[1].toLowerCase();
    var names = { aircraft: "aircraft", tech: "tech", terrains: "terrain", services: "service", campaigns: "campaign" };
    return names[group] || group;
  }
  return "mod";
}

// section: the label of a review row

// the unique types joined, for a list of paths
function typesOf(paths) {
  var seen = [];
  paths.forEach(function (p) {
    var t = typeOfPath(p);
    if (seen.indexOf(t) === -1) seen.push(t);
  });
  return seen.join(", ");
}

// the Kind text of one review row
// a structure folder shows the types of the mods inside it, or "files" when it holds none
function kindLabel(item, destination) {
  if (item.kind === "structure") {
    var base = String(destination || "").replace(/\/+$/, "");
    var inside = (item.contains || []).map(function (c) {
      return base + c.path.slice(item.source.length);
    });
    return inside.length ? typesOf(inside) : "files";
  }
  var type = typeOfPath(destination);
  // case: a destination that names no group falls back to the package kind
  return type === "mod" ? item.kind : type;
}

module.exports = { typeOfPath, typesOf, kindLabel };
