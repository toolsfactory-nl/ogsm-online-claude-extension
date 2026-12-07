// request_card_deletion: cards are never deleted through the API or this extension. The tool
// looks the cards up and tells the user, with a link per card and OGSM, where to delete them
// by hand in OGSM.online. It only reads (GET); it never sends a DELETE.

import { ApiError } from "./api.js";

export const CARD_KINDS = ["objective", "goal", "strategy", "indicator", "action"];
export const MAX_CARDS = 50;

const PLURAL = { objective: "objectives", goal: "goals", strategy: "strategies", indicator: "indicators", action: "actions" };

const KIND_LABEL = {
  nl: { objective: "ambitie", goal: "doelstelling", strategy: "strategische keuze", indicator: "indicator", action: "actie" },
  en: { objective: "objective", goal: "goal", strategy: "strategy", indicator: "indicator", action: "action" },
};

const TEXT = {
  nl: {
    notDeleted:
      "Ik heb deze onderdelen niet verwijderd: verwijderen kan niet via de koppeling. Verwijder ze zelf in " +
      "OGSM.online via de link (ze komen dan in Verwijderde items):",
    notFound: "Deze onderdelen heb ik niet gevonden (ze bestaan niet of je mag ze niet zien):",
    notOnCanvas: (canvas) => `Deze onderdelen staan niet op de OGSM ${canvas}:`,
    noLink: "geen link beschikbaar",
  },
  en: {
    notDeleted:
      "I did not delete these items: deleting isn't possible through the connector. Delete them yourself in " +
      "OGSM.online using the links (they'll go to Deleted items):",
    notFound: "I could not find these items (they don't exist or you can't see them):",
    notOnCanvas: (canvas) => `These items are not on the OGSM ${canvas}:`,
    noLink: "no link available",
  },
};

function positiveId(value, name) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new ApiError(`${name} must be a positive integer id`);
  return number;
}

function parseCards(cards) {
  if (!Array.isArray(cards) || cards.length === 0) throw new ApiError("cards must be a non-empty array of { kind, id }");
  if (cards.length > MAX_CARDS) throw new ApiError(`Pass at most ${MAX_CARDS} cards at a time.`);
  const seen = new Set();
  const parsed = [];
  cards.forEach((card, index) => {
    const kind = card?.kind;
    if (!CARD_KINDS.includes(kind)) throw new ApiError(`cards[${index}].kind must be one of ${CARD_KINDS.join(", ")}`);
    const id = positiveId(card.id, `cards[${index}].id`);
    const key = `${kind}:${id}`;
    if (!seen.has(key)) parsed.push({ kind, id });
    seen.add(key);
  });
  return parsed;
}

// The places (relation id + canvas id) of a card. API v3 gives relations[] with
// { id, ogsm_canvas_id }; ogsm_canvases[] is the fallback for a card without relations.
function placesOf(record) {
  const relations = Array.isArray(record.relations) ? record.relations : [];
  const places = relations
    .filter((r) => r && r.id !== undefined && r.id !== null && r.ogsm_canvas_id !== undefined)
    .map((r) => ({ relationId: String(r.id), canvasId: Number(r.ogsm_canvas_id) }));
  if (places.length > 0) return places;
  return (record.ogsm_canvases || []).filter((c) => c && c.id !== undefined).map((c) => ({ relationId: null, canvasId: Number(c.id) }));
}

async function canvasNames(client) {
  try {
    const canvases = await client.getAll("ogsm_canvases.json");
    return new Map(canvases.map((c) => [Number(c.id), c.name ?? c.title]));
  } catch (error) {
    // Names are nice to have; a refused token or a rate limit is still reported.
    if (error instanceof ApiError && (error.status === 401 || error.status === 429)) throw error;
    return new Map();
  }
}

export async function requestCardDeletion(client, args, environment) {
  const cards = parseCards(args.cards);
  const canvasId = args.canvas_id === undefined || args.canvas_id === null ? undefined : positiveId(args.canvas_id, "canvas_id");
  const language = args.language === "en" ? "en" : "nl";
  const text = TEXT[language];
  const label = KIND_LABEL[language];

  // No show endpoints in API v3: read each kind's index once and find the cards in it.
  const indexes = new Map();
  for (const kind of new Set(cards.map((c) => c.kind))) {
    // All records of the kind (no canvas_id filter), so a card on another OGSM is told apart from one
    // that does not exist.
    indexes.set(kind, new Map((await client.getAll(`${PLURAL[kind]}.json`)).map((r) => [Number(r.id), r])));
  }
  const names = await canvasNames(client);
  const canvasName = (id) => names.get(id) || `OGSM ${id}`;

  const notDeleted = [];
  const notFound = [];
  for (const { kind, id } of cards) {
    const record = indexes.get(kind).get(id);
    if (!record) {
      notFound.push({ id, kind, reason: "not_found" });
      continue;
    }
    const title = record.title || `${label[kind]} ${id}`;
    let places = placesOf(record);
    if (canvasId !== undefined) {
      places = places.filter((p) => p.canvasId === canvasId);
      if (places.length === 0) {
        notFound.push({ id, kind, title, reason: "not_on_canvas" });
        continue;
      }
    }
    if (places.length === 0) places = [{ relationId: null, canvasId: null }];
    for (const place of places) {
      notDeleted.push({
        id,
        kind,
        title,
        canvas: place.canvasId === null ? null : { id: place.canvasId, name: canvasName(place.canvasId) },
        url: place.relationId === null ? null : `${environment.baseUrl}/ogsm/relations/${encodeURIComponent(place.relationId)}`,
      });
    }
  }

  const blocks = [];
  if (notDeleted.length > 0) {
    const lines = notDeleted.map((item) => {
      const what = canvasId === undefined && item.canvas ? `${label[item.kind]}, ${item.canvas.name}` : label[item.kind];
      return `- ${item.title} (${what}): ${item.url || text.noLink}`;
    });
    blocks.push([text.notDeleted, ...lines].join("\n"));
  }
  const missing = notFound.filter((item) => item.reason === "not_found");
  if (missing.length > 0) blocks.push([text.notFound, ...missing.map((i) => `- ${label[i.kind]} ${i.id}`)].join("\n"));
  const elsewhere = notFound.filter((item) => item.reason === "not_on_canvas");
  if (elsewhere.length > 0) {
    blocks.push(
      [text.notOnCanvas(`${canvasName(canvasId)} (${canvasId})`), ...elsewhere.map((i) => `- ${i.title} (${label[i.kind]} ${i.id})`)].join(
        "\n"
      )
    );
  }
  // deleted is always empty: cards are never deleted through the API.
  const result = { deleted: [], not_deleted: notDeleted, message: blocks.join("\n\n") };
  if (notFound.length > 0) result.not_found = notFound;
  return result;
}
