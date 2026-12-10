import { describe, expect, it } from "vitest";
import {
  etaRangeMinutes,
  formatCountdown,
  formatDistance,
  formatEtaRange,
  etaRemainingMinutes,
  haversineMeters,
  LIVE_ETA_MAX_SECONDS,
  LIVE_ETA_MIN_SECONDS,
  liveEtaSeconds,
  riderLegMinutes,
} from "./orders";
import {
  DEFAULT_RIDER_COMMISSION_KOBO,
  DEFAULT_ZONE_ETA_MINUTES,
  parseDeliveryZones,
  resolveDeliveryFee,
  toOrderingSettings,
} from "./settings";

describe("ETA range helpers (v57)", () => {
  it("turns a point estimate into a -5/+15 window", () => {
    expect(etaRangeMinutes(30)).toEqual({ min: 25, max: 45 });
    expect(formatEtaRange(30)).toBe("25–45 min");
  });

  it("never promises less than 5 minutes", () => {
    expect(etaRangeMinutes(3)).toEqual({ min: 5, max: 20 });
    expect(formatEtaRange(2)).toBe("5–20 min");
  });

  it("rounds fractional estimates before ranging", () => {
    expect(formatEtaRange(29.6)).toBe("25–45 min");
  });
});

describe("etaRemainingMinutes (v57 countdown)", () => {
  const placedAt = new Date("2026-12-10T12:00:00Z").toISOString();

  it("subtracts whole elapsed minutes", () => {
    const now = new Date("2026-12-10T12:10:30Z").getTime(); // 10.5 min elapsed
    expect(etaRemainingMinutes(30, placedAt, now)).toBe(20);
  });

  it("bottoms out at zero once the estimate has passed", () => {
    const now = new Date("2026-12-10T13:00:00Z").getTime();
    expect(etaRemainingMinutes(30, placedAt, now)).toBe(0);
  });

  it("never exceeds the estimate when clocks disagree", () => {
    const now = new Date("2026-12-10T11:50:00Z").getTime(); // before placedAt
    expect(etaRemainingMinutes(30, placedAt, now)).toBe(30);
  });
});

describe("riderLegMinutes (v57)", () => {
  it("is ETA minus kitchen prep", () => {
    expect(riderLegMinutes(45, 20)).toBe(25);
  });

  it("clamps to a sensible minimum when prep eats the estimate", () => {
    expect(riderLegMinutes(20, 25)).toBe(5);
  });
});

describe("parseDeliveryZones ETA (v57)", () => {
  it("defaults missing ETA to the zone fallback", () => {
    const zones = parseDeliveryZones(
      JSON.stringify([{ id: 1, name: "Kuchiika", feeKobo: 50000 }]),
    );
    expect(zones).toHaveLength(1);
    expect(zones[0].etaMinutes).toBe(DEFAULT_ZONE_ETA_MINUTES);
  });

  it("keeps a stored ETA and caps it at 240 minutes", () => {
    const zones = parseDeliveryZones(
      JSON.stringify([
        { id: 1, name: "Near", feeKobo: 30000, etaMinutes: 15 },
        { id: 2, name: "Far", feeKobo: 90000, etaMinutes: 999 },
      ]),
    );
    expect(zones[0].etaMinutes).toBe(15);
    expect(zones[1].etaMinutes).toBe(240);
  });

  it("still drops malformed rows", () => {
    const zones = parseDeliveryZones(
      JSON.stringify([
        { id: 1, name: "Good zone", feeKobo: 1000, etaMinutes: 20, active: false },
        { id: "oops", name: "Bad id", feeKobo: 1000 },
        { id: 2, name: "X", feeKobo: 1000 },
      ]),
    );
    expect(zones).toHaveLength(1);
    expect(zones[0].active).toBe(false);
  });
});

describe("resolveDeliveryFee ETA (v57)", () => {
  const ordering = toOrderingSettings([
    { key: "ordering_delivery_enabled", value: "true" },
    { key: "ordering_delivery_fee_kobo", value: "70000" },
    {
      key: "ordering_delivery_zones",
      value: JSON.stringify([
        { id: 5, name: "Gwarinpa", feeKobo: 120000, etaMinutes: 35, active: true },
      ]),
    },
  ]);

  it("returns the zone travel time for a picked zone", () => {
    const quote = resolveDeliveryFee(ordering, 5);
    expect(quote).not.toBeNull();
    expect(quote!.etaMinutes).toBe(35);
    expect(quote!.zoneName).toBe("Gwarinpa");
  });

  it('falls back to the default estimate for "Other areas"', () => {
    const quote = resolveDeliveryFee(ordering, null);
    expect(quote).not.toBeNull();
    expect(quote!.etaMinutes).toBe(DEFAULT_ZONE_ETA_MINUTES);
  });

  it("refuses unknown zones instead of quoting silently", () => {
    expect(resolveDeliveryFee(ordering, 999)).toBeNull();
  });
});

describe("rider commission setting (v57)", () => {
  it("defaults to ₦500 per delivery", () => {
    const s = toOrderingSettings([]);
    expect(s.riderCommissionKobo).toBe(DEFAULT_RIDER_COMMISSION_KOBO);
  });

  it("reads a stored override", () => {
    const s = toOrderingSettings([
      { key: "ordering_rider_commission_kobo", value: "80000" },
    ]);
    expect(s.riderCommissionKobo).toBe(80000);
  });
});

describe("live ETA from rider speed (v58)", () => {
  it("haversineMeters measures a known distance", () => {
    // ~1.11 km per 0.01° of latitude at the equator.
    const d = haversineMeters({ lat: 9.05, lng: 7.48 }, { lat: 9.06, lng: 7.48 });
    expect(d).toBeGreaterThan(1050);
    expect(d).toBeLessThan(1170);
  });

  it("same point is zero", () => {
    expect(haversineMeters({ lat: 9, lng: 7 }, { lat: 9, lng: 7 })).toBe(0);
  });

  it("moving rider: distance × detour ÷ speed + arrival buffer", () => {
    // 2 km straight-line, 8 m/s (~29 km/h): 2000 × 1.35 / 8 + 90 = 427.5 → 428
    expect(liveEtaSeconds(2000, 8, null)).toBe(428);
  });

  it("even at the doorstep the 90 s arrival buffer applies", () => {
    expect(liveEtaSeconds(0, 20, null)).toBe(90);
    expect(liveEtaSeconds(50, 20, null)).toBe(93);
  });

  it("clamps far-away slow rides to the 3 h maximum", () => {
    expect(liveEtaSeconds(200_000, 1, null)).toBe(LIVE_ETA_MAX_SECONDS);
  });

  it("a stopped rider falls back to the static ETA", () => {
    expect(liveEtaSeconds(2000, 0.4, 900)).toBe(900);
    expect(liveEtaSeconds(2000, null, 900)).toBe(900);
  });

  it("negative fallback (overdue static ETA) clamps to zero", () => {
    expect(liveEtaSeconds(2000, null, -120)).toBe(0);
  });

  it("no fix and no fallback gives null — caller hides the countdown", () => {
    expect(liveEtaSeconds(2000, null, null)).toBeNull();
    expect(liveEtaSeconds(2000, undefined, null)).toBeNull();
  });

  it("formatCountdown renders mm:ss and h:mm:ss", () => {
    expect(formatCountdown(0)).toBe("00:00");
    expect(formatCountdown(65)).toBe("01:05");
    expect(formatCountdown(600)).toBe("10:00");
    expect(formatCountdown(3661)).toBe("1:01:01");
  });

  it("formatDistance switches to km at 1000 m", () => {
    expect(formatDistance(850)).toBe("850 m");
    expect(formatDistance(2400)).toBe("2.4 km");
  });
});
