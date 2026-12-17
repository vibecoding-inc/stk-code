import test from "node:test";
import assert from "node:assert/strict";
import { buildDiscordAvatarUrls, makeFallbackAvatarDataUri } from "../src/avatars.mjs";
import {
  formatDailyBadgeText,
  formatKartLabel,
  formatTimeMs,
  formatTrackLabel,
} from "../src/compositor.mjs";

test("buildDiscordAvatarUrls prioritizes guild avatar, then global, then default embed avatar", () => {
  const urls = buildDiscordAvatarUrls({
    user_id: "123456789012345678",
    guild_id: "987654321098765432",
    avatar: "a_globalhash123",
    guild_avatar: "guildhash456",
  });
  assert.equal(urls.length, 3);
  assert.equal(
    urls[0],
    "https://cdn.discordapp.com/guilds/987654321098765432/users/123456789012345678/avatars/guildhash456.png?size=128"
  );
  assert.equal(
    urls[1],
    "https://cdn.discordapp.com/avatars/123456789012345678/a_globalhash123.png?size=128"
  );
  assert.match(urls[2], /^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/[0-5]\.png$/);
});

test("buildDiscordAvatarUrls rejects SSRF / path traversal inputs", () => {
  const urls = buildDiscordAvatarUrls({
    user_id: "123456789012345678",
    guild_id: "../evil.com",
    avatar: "../../etc/passwd",
    guild_avatar: "http://169.254.169.254/latest",
  });
  assert.equal(urls.length, 1);
  assert.match(urls[0], /^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/[0-5]\.png$/);
});

test("makeFallbackAvatarDataUri returns a valid SVG data URI", () => {
  const uri = makeFallbackAvatarDataUri("Tux", "1001");
  assert.ok(uri.startsWith("data:image/svg+xml;base64,"));
  const decoded = Buffer.from(uri.split(",")[1], "base64").toString("utf-8");
  assert.ok(decoded.includes(">T</text>"));
});

test("formatTimeMs, formatKartLabel, and formatTrackLabel format cleanly via lookups", () => {
  assert.equal(formatTimeMs(82415), "1:22.415");
  assert.equal(formatTimeMs(60005), "1:00.005");
  assert.equal(formatKartLabel("sara_the_racer"), "Pepper");
  assert.equal(formatKartLabel("sara_the_wizard"), "Sara");
  assert.equal(formatKartLabel("beastie"), "Godette");
  assert.equal(formatKartLabel("tux"), "Tux");
  assert.equal(formatKartLabel("my_addon_kart"), "My Addon Kart");
  assert.equal(formatTrackLabel("abyss"), "Antediluvian Abyss");
  assert.equal(formatTrackLabel("scotland"), "Nessie's Pond");
  assert.equal(formatTrackLabel("snowmountain"), "Northern Resort");
  assert.equal(formatTrackLabel("snowtuxpeak"), "Snow Peak");
  assert.equal(formatTrackLabel("volcano_island"), "Volcan Island");
  assert.equal(formatTrackLabel("custom_track"), "Custom Track");
});

test("formatDailyBadgeText formats Daily number and date cleanly", () => {
  assert.equal(formatDailyBadgeText(null), null);
  assert.equal(
    formatDailyBadgeText({ number: 42, date: "2026-12-01" }),
    "DAILY #42  •  2026-12-01"
  );
  assert.equal(formatDailyBadgeText({ number: 7 }), "DAILY #7");
  assert.equal(formatDailyBadgeText({ date: "2026-12-01" }), "DAILY  •  2026-12-01");
  assert.equal(formatDailyBadgeText({}), "DAILY CHALLENGE");
});
