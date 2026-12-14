import { expect, test } from "vitest";
import { descriptorKeys, parseDescriptors } from "../../electron/local-descriptors.js";

test("only numeric file records count, including a genuinely shared root directory", () => {
  const records = parseDescriptors(
    "p42\nfcwd\ntDIR\nn/\nftxt\ntREG\nn/app\nfrtd\ntDIR\nn/\n" +
      "f4\ntREG\nG0x1;0x1\nn/profile/identity\nf7\ntKQUEUE\nncount=0\n" +
      "f11\ntDIR\nG0x1;0x2\nn/\nf12\ntDIR\nG0x1;0x3\nn/\nf13\ntDIR\nn/unknown\n",
  );
  expect(records.map(({ fd }) => fd)).toEqual([4, 7, 11, 12, 13]);
  expect(descriptorKeys(records)).toEqual(["/profile/identity", "/", "/unknown"]);
});

test("inherited pipes and sockets match even with different fd numbers and missing or changing names", () => {
  const parent = new Set(
    descriptorKeys(parseDescriptors("p10\nf1\ntPIPE\nd0x123\nn->0x45, cnt=5\nf2\ntunix\nd0x678\n")),
  );
  const child = descriptorKeys(
    parseDescriptors(
      "p20\nf20\ntPIPE\nd0x123\nn->0x45\nf21\ntunix\nd0x678\nn->0x999\nf22\ntPIPE\nd0xabc\nn->0x45\n",
    ),
  );
  expect(child.filter((key) => parent.has(key))).toEqual(["PIPE:0x123", "unix:0x678"]);
});
