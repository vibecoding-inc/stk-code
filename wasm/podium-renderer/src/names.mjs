// Canonical SuperTuxKart kart and track display-name lookups matching
// `data/official_karts.xml`, `stk-assets/karts/*/kart.xml`, and
// `stk-assets/tracks/*/track.xml` (kept in sync with `wasm/worker/tracks.mjs`).

export const KART_NAMES = {
  adiumy: "Adiumy",
  amanda: "Amanda",
  beastie: "Godette",
  emule: "Emule",
  gavroche: "Gavroche",
  gnu: "Gnu",
  hexley: "Hexley",
  kiki: "Kiki",
  konqi: "Konqi",
  nolok: "Nolok",
  pidgin: "Pidgin",
  puffy: "Puffy",
  sara_the_racer: "Pepper",
  sara_the_wizard: "Sara",
  suzanne: "Suzanne",
  tux: "Tux",
  wilber: "Wilber",
  xue: "Xue",
};

export const TRACK_NAMES = {
  abyss: "Antediluvian Abyss",
  black_forest: "Black Forest",
  candela_city: "Candela City",
  cocoa_temple: "Cocoa Temple",
  cornfield_crossing: "Cornfield Crossing",
  fortmagma: "Fort Magma",
  gran_paradiso_island: "Gran Paradiso Island",
  hacienda: "Hacienda",
  lighthouse: "Around the Lighthouse",
  mines: "Old Mine",
  minigolf: "Minigolf",
  olivermath: "Oliver's Math Class",
  ravenbridge_mansion: "Ravenbridge Mansion",
  sandtrack: "Shifting Sands",
  scotland: "Nessie's Pond",
  snowmountain: "Northern Resort",
  snowtuxpeak: "Snow Peak",
  stk_enterprise: "STK Enterprise",
  volcano_island: "Volcan Island",
  xr591: "XR591",
  zengarden: "Zen Garden",
};

function titleCaseId(raw) {
  return raw
    .split(/[_-]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

export function formatKartLabel(kartId) {
  const raw = String(kartId || "").trim();
  if (!raw) return "";
  const lower = raw.toLowerCase();
  if (Object.hasOwn(KART_NAMES, lower)) return KART_NAMES[lower];
  return titleCaseId(raw);
}

export function formatTrackLabel(trackId) {
  const raw = String(trackId || "").trim();
  if (!raw) return "";
  const lower = raw.toLowerCase();
  if (Object.hasOwn(TRACK_NAMES, lower)) return TRACK_NAMES[lower];
  return titleCaseId(raw);
}
