import test from "node:test";
import assert from "node:assert/strict";
import { stableJson } from "../src/storage.js";

test("canonical export bytes preserve sorted JSON keys, nested values and the final newline", () => {
  const value = JSON.parse('{"β":[{"z":1,"a":"é\\n"},null,true],"01":1,"12":2,"3":3,"__proto__":{"b":0,"a":1},"constructor":false}');
  const original = structuredClone(value);
  assert.equal(stableJson(value), `{
  "3": 3,
  "12": 2,
  "01": 1,
  "__proto__": {
    "a": 1,
    "b": 0
  },
  "constructor": false,
  "β": [
    {
      "a": "é\\n",
      "z": 1
    },
    null,
    true
  ]
}
`);
  assert.deepEqual(value, original);
  assert.deepEqual(JSON.parse(stableJson(value)), original);
});

test("canonical export serialization keeps JSON omission and array position rules", () => {
  const value = Object.assign(Object.create(null), { z: undefined, a: [undefined, , null, 1] });
  assert.equal(stableJson(value), JSON.stringify({ a: [null, null, null, 1] }, null, 2) + "\n");
});

test("canonical export data ignores inherited hooks and handles repeated special names", () => {
  const inherited = {
    get inheritedValue() { throw new Error("unexpected inherited read"); },
    toJSON() { throw new Error("unexpected inherited hook"); },
  };
  const row = Object.assign(Object.create(inherited), { z: "γ", then: 2 });
  Object.defineProperty(row, "__proto__", { enumerable: true, value: { b: 2, a: 1 } });
  const expected = JSON.parse('{"__proto__":{"a":1,"b":2},"then":2,"z":"γ"}');
  const rows = Array.from({ length: 50 }, () => row);
  assert.equal(stableJson(rows), JSON.stringify(rows.map(() => expected), null, 2) + "\n");
  assert.equal(Object.getPrototypeOf(row), inherited);
});

test("a JSON hook still receives a null-prototype copy including nested records", () => {
  const seen = [];
  const entry = {
    children: [{ name: "synthetic" }],
    toJSON(key) {
      seen.push(key);
      assert.equal(Object.getPrototypeOf(this), null);
      assert.equal(Object.getPrototypeOf(this.children[0]), null);
      return this.children[0];
    },
  };
  assert.equal(stableJson({ outer: [entry] }), JSON.stringify({
    outer: [{ name: "synthetic" }],
  }, null, 2) + "\n");
  assert.deepEqual(seen, ["0"]);
});
