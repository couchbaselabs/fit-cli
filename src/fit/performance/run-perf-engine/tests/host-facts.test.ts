import assert from "node:assert/strict";
import { test } from "node:test";
import { hostDebugItems, parseCpuInfo } from "../host-facts.js";

const CPUINFO = `processor\t: 0
vendor_id\t: GenuineIntel
model\t\t: 85
model name\t: Intel(R) Xeon(R) Platinum 8124M CPU @ 3.00GHz
stepping\t: 4
microcode\t: 0x2007006
cpu MHz\t\t: 2999.998

processor\t: 1
model name\t: Something else
stepping\t: 7
microcode\t: 0x5003901
`;

test("parseCpuInfo reads the first processor only", () => {
  assert.deepEqual(parseCpuInfo(CPUINFO), {
    model: "Intel(R) Xeon(R) Platinum 8124M CPU @ 3.00GHz",
    stepping: "4",
    microcode: "0x2007006",
  });
});

test("parseCpuInfo leaves out what isn't there", () => {
  assert.deepEqual(parseCpuInfo("processor\t: 0\nmodel name\t: Apple M2\n"), { model: "Apple M2", stepping: undefined, microcode: undefined });
  assert.deepEqual(parseCpuInfo(""), { model: undefined, stepping: undefined, microcode: undefined });
});

test("hostDebugItems puts the stepping with the model and skips absent facts", () => {
  assert.deepEqual(
    hostDebugItems({ model: "Xeon 8124M", stepping: "4", microcode: "0x2007006" }, { instanceId: "i-0abc", instanceType: "c5.4xlarge" }),
    [
      { label: "Host CPU model", description: "Xeon 8124M (stepping 4)" },
      { label: "Host CPU microcode", description: "0x2007006" },
      { label: "Host instance id", description: "i-0abc" },
      { label: "Host instance type", description: "c5.4xlarge" },
    ],
  );
  assert.deepEqual(hostDebugItems({ model: "Apple M2" }, {}), [{ label: "Host CPU model", description: "Apple M2" }]);
  assert.deepEqual(hostDebugItems({}, {}), []);
});
