import { describe, expect, it, vi } from "vitest";

describe("theme defaults", () => {
  it("defaults to graphite on iOS and velvet on desktop", async () => {
    vi.resetModules();
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", maxTouchPoints: 5 });
    const iosMod = await import("./themes");
    expect(iosMod.DEFAULT_THEME).toBe("graphite");
    expect(iosMod.storedTheme()).toBe("graphite");

    vi.resetModules();
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", maxTouchPoints: 0 });
    const macMod = await import("./themes");
    expect(macMod.DEFAULT_THEME).toBe("velvet");
    expect(macMod.storedTheme()).toBe("velvet");
    vi.unstubAllGlobals();
  });
});
