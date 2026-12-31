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
