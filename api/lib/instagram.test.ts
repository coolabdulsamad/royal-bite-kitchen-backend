import { describe, expect, it } from "vitest";
import { buildPayload, clipText, IG_TEXT_LIMIT } from "./instagram";
import {
  DEFAULT_INSTAGRAM_SETTINGS,
  instagramIsLive,
  toInstagramSettings,
  toOrderingSettings,
} from "@contracts/settings";

describe("instagram transport", () => {
  it("addresses the customer by ig_sid with plain text", () => {
    const payload = buildPayload("17841400123456789", { text: "Hello!" });
    expect(payload).toEqual({
      recipient: { id: "17841400123456789" },
      message: { text: "Hello!" },
    });
  });

  it("caps quick replies at 13 with Meta's 20-char title limit", () => {
    const chips = Array.from({ length: 20 }, (_, i) => ({
      title: `A very long menu item name number ${i}`,
      payload: `item_${i}`,
    }));
    const payload = buildPayload("123", { text: "Pick:", quickReplies: chips }) as {
      message: { quick_replies: { content_type: string; title: string; payload: string }[] };
    };
    expect(payload.message.quick_replies).toHaveLength(13);
    expect(payload.message.quick_replies[0].content_type).toBe("text");
    expect(payload.message.quick_replies[0].title.length).toBeLessThanOrEqual(20);
    expect(payload.message.quick_replies[0].payload).toBe("item_0");
  });

  it("clips text to Meta's 1000-character Instagram limit", () => {
    const long = "x".repeat(1500);
    expect(clipText(long)).toHaveLength(IG_TEXT_LIMIT);
    expect(clipText(long).endsWith("…")).toBe(true);
    const payload = buildPayload("123", { text: long }) as { message: { text: string } };
    expect(payload.message.text).toHaveLength(IG_TEXT_LIMIT);
  });
});

describe("instagram settings", () => {
  it("falls back to defaults when nothing is stored", () => {
    const ig = toInstagramSettings([]);
    expect(ig.pageId).toBe("");
    expect(ig.welcomeText).toBe(DEFAULT_INSTAGRAM_SETTINGS.welcomeText);
    expect(instagramIsLive(ig)).toBe(false);
  });

  it("parses stored rows and treats token+page id as live", () => {
    const ig = toInstagramSettings([
      { key: "instagram_page_id", value: " 17841400000000000 " },
      { key: "instagram_access_token", value: "EAAGtoken" },
      { key: "instagram_username", value: "@royalbitekitchen" },
      { key: "instagram_verify_token", value: "pick-a-secret" },
      { key: "instagram_welcome_text", value: "Welcome! Reply MENU to order." },
    ]);
    expect(ig.pageId).toBe("17841400000000000");
    expect(ig.username).toBe("@royalbitekitchen");
    expect(ig.verifyToken).toBe("pick-a-secret");
    expect(ig.welcomeText).toBe("Welcome! Reply MENU to order.");
    expect(instagramIsLive(ig)).toBe(true);
  });

  it("reads the instagram channel toggle from ordering settings", () => {
    expect(toOrderingSettings([]).instagramEnabled).toBe(false);
    expect(
      toOrderingSettings([{ key: "ordering_instagram_enabled", value: "true" }]).instagramEnabled,
    ).toBe(true);
  });
});
