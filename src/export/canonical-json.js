// A shared empty prototype lets the engine reuse object shapes for records
// with the same keys. It exposes no inherited names, including "__proto__".
const EMPTY_PROTOTYPE = Object.freeze(Object.create(null));

function sortJsonValue(value, prototype = EMPTY_PROTOTYPE) {
  if (Array.isArray(value)) return value.map((item) => sortJsonValue(item, prototype));
  if (!value || typeof value !== "object") return value;
  const keys = Object.keys(value).sort();
  // An explicit toJSON hook can inspect its receiver and any nested values.
  // Keep the original null prototypes throughout that subtree.
  const childPrototype = keys.includes("toJSON") ? null : prototype;
  const sorted = Object.create(childPrototype);
  for (const key of keys) sorted[key] = sortJsonValue(value[key], childPrototype);
  return sorted;
}

export function stableJson(value) {
  return `${JSON.stringify(sortJsonValue(value), null, 2)}\n`;
}
