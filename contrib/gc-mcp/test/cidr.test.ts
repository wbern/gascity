import { describe, expect, it } from "vitest";
import { inAnyCidr, parseCidr } from "../src/cidr.js";

describe("cidr", () => {
  const nets = ["160.79.104.0/21", "153.61.208.0/20"].map(parseCidr);

  it("matches inside, rejects outside and handles IPv4-mapped IPv6", () => {
    expect(inAnyCidr("160.79.104.1", nets)).toBe(true);
    expect(inAnyCidr("160.79.111.255", nets)).toBe(true);
    expect(inAnyCidr("160.79.112.0", nets)).toBe(false);
    expect(inAnyCidr("::ffff:153.61.215.9", nets)).toBe(true);
    expect(inAnyCidr("8.8.8.8", nets)).toBe(false);
  });

  it("handles /0 and /32", () => {
    expect(inAnyCidr("8.8.8.8", [parseCidr("0.0.0.0/0")])).toBe(true);
    expect(inAnyCidr("10.0.0.1", [parseCidr("10.0.0.1/32")])).toBe(true);
    expect(inAnyCidr("10.0.0.2", [parseCidr("10.0.0.1/32")])).toBe(false);
  });

  it("never matches garbage or undefined", () => {
    expect(inAnyCidr(undefined, nets)).toBe(false);
    expect(inAnyCidr("not-an-ip", nets)).toBe(false);
    expect(inAnyCidr("999.1.1.1", nets)).toBe(false);
  });

  it("rejects a bad CIDR", () => {
    for (const bad of ["1.2.3.4/40", "nope", "1.2.3.4", "1.2.3.4/", "1.2.3.4/1.5", "1.2.3/8"]) {
      expect(() => parseCidr(bad), bad).toThrow(/bad CIDR/);
    }
  });
});
