import { describe, it, expect } from "vitest";
import { parseCidr, inAnyCidr } from "../src/cidr.js";
describe("cidr", () => {
  const c = ["160.79.104.0/21", "153.61.208.0/20"].map(parseCidr);
  it("matches inside, rejects outside, handles mapped v6", () => {
    expect(inAnyCidr("160.79.104.1", c)).toBe(true);
    expect(inAnyCidr("160.79.111.255", c)).toBe(true);
    expect(inAnyCidr("160.79.112.0", c)).toBe(false);
    expect(inAnyCidr("::ffff:153.61.215.9", c)).toBe(true);
    expect(inAnyCidr("8.8.8.8", c)).toBe(false);
  });
  it("never matches garbage or undefined", () => {
    expect(inAnyCidr(undefined, c)).toBe(false);
    expect(inAnyCidr("not-an-ip", c)).toBe(false);
    expect(inAnyCidr("999.1.1.1", c)).toBe(false);
  });
  it("rejects a bad CIDR", () => {
    expect(() => parseCidr("1.2.3.4/40")).toThrow();
    expect(() => parseCidr("nope")).toThrow();
  });
  it("rejects a malformed mask instead of widening it to 0.0.0.0/0 (#286 review)", () => {
    for (const bad of ["1.2.3.4/", "1.2.3.4", "1.2.3.4/ 8", "1.2.3.4/8 ", "1.2.3.4/0x8", "1.2.3.4/1e1", "1.2.3.4/8/9", "1.2.3.4/-0", "1.2.3.4/+8", "1.2.3.4/08.0", "1.2.3.4/123", "1.2.3.4/33"])
      expect(() => parseCidr(bad), bad).toThrow(/bad CIDR/);
  });
  it("still accepts every well-formed mask, including /0 and /32", () => {
    expect(parseCidr("0.0.0.0/0")).toEqual({ net: 0, mask: 0 });
    expect(parseCidr("10.1.2.3/8")).toEqual({ net: 0x0a000000, mask: 0xff000000 });
    expect(parseCidr("100.119.137.12/32").mask).toBe(0xffffffff);
    expect(inAnyCidr("100.119.137.13", [parseCidr("100.119.137.12/32")])).toBe(false);
  });
});
