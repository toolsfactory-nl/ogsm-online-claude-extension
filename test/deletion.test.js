import { test } from "node:test";
import assert from "node:assert/strict";
import { EnvironmentGate } from "../server/environments.js";
import { callTool, toolList } from "../server/tools.js";

const ENVIRONMENT = { host: "klant.ogsm.online", baseUrl: "https://klant.ogsm.online", token: "test-token", slot: 1 };

const CANVASES = [
  { id: 3, name: "Toolsfactory 2027" },
  { id: 4, name: "Team Sales" },
];
const GOALS = [
  {
    id: 301,
    title: "Klanttevredenheid verhogen",
    relations: [
      { id: "aaaa-301-3", ogsm_canvas_id: 3 },
      { id: "bbbb-301-4", ogsm_canvas_id: 4 },
    ],
  },
];
const ACTIONS = [{ id: 501, title: "Enquête versturen", relations: [{ id: "cccc-501-3", ogsm_canvas_id: 3 }] }];

const HTML_404 = { status: 404, body: "<!DOCTYPE html><html><body>The page you were looking for doesn't exist.</body></html>" };

const json = (status, body) => ({ status, body: JSON.stringify(body) });

// Answers GETs from the fixtures above and DELETEs with `onDelete(kind, id)`.
function server({ onDelete = () => HTML_404 } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    calls.push({ method: init.method, path: pathname, query: searchParams.toString() });
    const path = pathname.replace(/^\/api\/v3\//, "");
    let answer;
    if (init.method === "GET") {
      const index = { "ogsm_canvases.json": CANVASES, "goals.json": GOALS, "actions.json": ACTIONS }[path] ?? [];
      answer = json(200, { data: index, meta: { next_page: null } });
    } else if (init.method === "DELETE") {
      const [, plural, id] = path.match(/^(\w+)\/(\d+)\.json$/);
      answer = onDelete(plural, Number(id));
    } else {
      answer = json(500, { error: "unexpected" });
    }
    return { ok: answer.status < 300, status: answer.status, text: async () => answer.body };
  };
  const gate = new EnvironmentGate([ENVIRONMENT]);
  const { key } = gate.select(ENVIRONMENT.host);
  const call = async (args) => {
    const result = await callTool("request_card_deletion", { environment_session: key, ...args }, { gate, fetch });
    const text = result.content[0].text;
    return { isError: !!result.isError, text, data: result.isError ? undefined : JSON.parse(text).data };
  };
  return { call, calls };
}

const NL_HEADER =
  "Ik heb deze onderdelen niet verwijderd: verwijderen kan niet via de koppeling. Verwijder ze zelf in " +
  "OGSM.online via de link (ze komen dan in Verwijderde items):";
const EN_HEADER =
  "I did not delete these items: deleting isn't possible through the connector. Delete them yourself in " +
  "OGSM.online using the links (they'll go to Deleted items):";

test("request_card_deletion is read only, non destructive and forbids workarounds", () => {
  const tool = toolList().find((t) => t.name === "request_card_deletion");
  assert.deepEqual(tool.annotations, { readOnlyHint: true, destructiveHint: false });
  assert.match(tool.description, /deletes nothing/);
  assert.match(tool.description, /verbatim/);
  assert.match(tool.description, /Never work around this by clearing the title or other fields, changing the status/);
  assert.match(tool.description, /archiving/);
  assert.deepEqual(tool.inputSchema.required, ["environment_session", "cards"]);
});

test("a card on several canvases without canvas_id: one link per OGSM, with its name", async () => {
  const { call } = server();
  const { isError, data, text } = await call({ cards: [{ kind: "goal", id: 301 }] });
  assert.ok(!isError, text);
  assert.deepEqual(data.deleted, []);
  assert.deepEqual(data.not_deleted, [
    {
      id: 301,
      kind: "goal",
      title: "Klanttevredenheid verhogen",
      canvas: { id: 3, name: "Toolsfactory 2027" },
      url: "https://klant.ogsm.online/ogsm/relations/aaaa-301-3",
    },
    {
      id: 301,
      kind: "goal",
      title: "Klanttevredenheid verhogen",
      canvas: { id: 4, name: "Team Sales" },
      url: "https://klant.ogsm.online/ogsm/relations/bbbb-301-4",
    },
  ]);
  assert.equal(
    data.message,
    `${NL_HEADER}\n` +
      "- Klanttevredenheid verhogen (doelstelling, Toolsfactory 2027): https://klant.ogsm.online/ogsm/relations/aaaa-301-3\n" +
      "- Klanttevredenheid verhogen (doelstelling, Team Sales): https://klant.ogsm.online/ogsm/relations/bbbb-301-4"
  );
});

test("with canvas_id only that OGSM is linked, in the exact message format", async () => {
  const { call, calls } = server();
  const { data } = await call({ cards: [{ kind: "goal", id: 301 }, { kind: "action", id: 501 }], canvas_id: 4 });
  assert.deepEqual(
    data.not_deleted.map((i) => i.url),
    ["https://klant.ogsm.online/ogsm/relations/bbbb-301-4"]
  );
  assert.ok(data.message.startsWith(`${NL_HEADER}\n- Klanttevredenheid verhogen (doelstelling): https://klant.ogsm.online/ogsm/relations/bbbb-301-4`));
  assert.deepEqual(data.not_found, [{ id: 501, kind: "action", title: "Enquête versturen", reason: "not_on_canvas" }]);
  assert.match(data.message, /Deze onderdelen staan niet op de OGSM Team Sales \(4\):\n- Enquête versturen \(actie 501\)/);
  // No DELETE is sent for a card that is not on the requested canvas.
  assert.deepEqual(
    calls.filter((c) => c.method === "DELETE").map((c) => c.path),
    ["/api/v3/goals/301.json"]
  );
});

test("English environment gets the English message", async () => {
  const { call } = server();
  const { data } = await call({ cards: [{ kind: "action", id: 501 }], language: "en" });
  assert.equal(data.message, `${EN_HEADER}\n- Enquête versturen (action, Toolsfactory 2027): https://klant.ogsm.online/ogsm/relations/cccc-501-3`);
});

test("today's HTML 404 on DELETE is ignored and the tool does not fail", async () => {
  const { call, calls } = server();
  const { isError, data } = await call({ cards: [{ kind: "goal", id: 301 }] });
  assert.ok(!isError);
  assert.equal(data.server_notices, undefined);
  assert.deepEqual(
    calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`),
    ["DELETE /api/v3/goals/301.json"]
  );
});

test("a 405 delete_not_supported answer adds the server's message and links under ours", async () => {
  const { call } = server({
    onDelete: (plural, id) =>
      json(405, {
        error: "delete_not_supported",
        message_nl: "Verwijderen kan niet via de API. Verwijder het in OGSM.online.",
        message_en: "Deleting isn't possible through the API. Delete it in OGSM.online.",
        id,
        title: "Klanttevredenheid verhogen",
        links: ["https://klant.ogsm.online/ogsm/relations/aaaa-301-3"],
      }),
  });
  const { data } = await call({ cards: [{ kind: "goal", id: 301 }] });
  assert.deepEqual(data.deleted, []);
  assert.equal(data.not_deleted.length, 2);
  assert.ok(data.message.startsWith(NL_HEADER));
  assert.ok(
    data.message.endsWith(
      "OGSM.online meldt:\nVerwijderen kan niet via de API. Verwijder het in OGSM.online.\n" +
        "- https://klant.ogsm.online/ogsm/relations/aaaa-301-3"
    ),
    data.message
  );
  assert.deepEqual(data.server_notices, [
    {
      id: 301,
      kind: "goal",
      title: "Klanttevredenheid verhogen",
      message: "Verwijderen kan niet via de API. Verwijder het in OGSM.online.",
      links: ["https://klant.ogsm.online/ogsm/relations/aaaa-301-3"],
    },
  ]);
});

test("link objects in a 405 body are shown with their url", async () => {
  const { call } = server({
    onDelete: () =>
      json(405, {
        error: "delete_not_supported",
        message_en: "Not through the API.",
        links: [{ url: "https://klant.ogsm.online/ogsm/relations/cccc-501-3", canvas: { id: 3, name: "Toolsfactory 2027" } }],
      }),
  });
  const { data } = await call({ cards: [{ kind: "action", id: 501 }], language: "en" });
  assert.match(data.message, /OGSM.online says:\nNot through the API.\n- Toolsfactory 2027: https:\/\/klant.ogsm.online\/ogsm\/relations\/cccc-501-3$/);
});

test("an unknown id is reported as not found, and no DELETE is sent for it", async () => {
  const { call, calls } = server();
  const { isError, data } = await call({ cards: [{ kind: "goal", id: 999 }] });
  assert.equal(calls.filter((c) => c.method === "DELETE").length, 0);
  assert.ok(!isError);
  assert.deepEqual(data.not_deleted, []);
  assert.deepEqual(data.not_found, [{ id: 999, kind: "goal", reason: "not_found" }]);
  assert.equal(data.message, "Deze onderdelen heb ik niet gevonden (ze bestaan niet of je mag ze niet zien):\n- doelstelling 999");
});

test("other DELETE answers (403 read_only_token, network errors) never make the tool fail", async () => {
  for (const onDelete of [
    () => json(403, { error: "read_only_token" }),
    () => {
      throw new Error("connection reset");
    },
  ]) {
    const { call } = server({ onDelete });
    const { isError, data } = await call({ cards: [{ kind: "action", id: 501 }] });
    assert.ok(!isError);
    assert.equal(data.not_deleted.length, 1);
  }
});

test("bad input is refused before any request", async () => {
  for (const args of [{ cards: [] }, { cards: [{ kind: "label", id: 1 }] }, { cards: [{ kind: "goal", id: 0 }] }, { cards: [{ kind: "goal", id: 1 }], canvas_id: -1 }]) {
    const { call, calls } = server();
    const result = await call(args);
    assert.ok(result.isError, JSON.stringify(args));
    assert.equal(calls.length, 0);
  }
});

test("after an answer other than 405 delete_not_supported no further DELETE is sent", async () => {
  const { call, calls } = server();
  const { data } = await call({ cards: [{ kind: "goal", id: 301 }, { kind: "action", id: 501 }] });
  assert.equal(data.not_deleted.length, 3);
  assert.equal(calls.filter((c) => c.method === "DELETE").length, 1);
});

test("a 405 for every card is asked for every card", async () => {
  const { call, calls } = server({ onDelete: () => json(405, { error: "delete_not_supported", message_nl: "Nee." }) });
  const { data } = await call({ cards: [{ kind: "goal", id: 301 }, { kind: "action", id: 501 }] });
  assert.equal(calls.filter((c) => c.method === "DELETE").length, 2);
  assert.ok(data.message.endsWith("OGSM.online meldt:\nNee."), data.message);
});

test("a 2xx HTML page is not taken for a deletion; a 204 is reported honestly", async () => {
  const html = server({ onDelete: () => ({ status: 200, body: "<html>ok</html>" }) });
  const shown = (await html.call({ cards: [{ kind: "action", id: 501 }] })).data;
  assert.deepEqual(shown.deleted, []);
  assert.equal(shown.not_deleted.length, 1);
  const gone = server({ onDelete: () => ({ status: 204, body: "" }) });
  const data = (await gone.call({ cards: [{ kind: "action", id: 501 }] })).data;
  assert.deepEqual(data.deleted, [{ id: 501, kind: "action", title: "Enquête versturen" }]);
  assert.equal(data.message, "Verwijderd door OGSM.online:\n- Enquête versturen (actie)");
});

test("Dutch kind labels follow the app: a strategy is a strategische keuze", async () => {
  const { call } = server();
  const { data } = await call({ cards: [{ kind: "strategy", id: 77 }] });
  assert.equal(data.message, "Deze onderdelen heb ik niet gevonden (ze bestaan niet of je mag ze niet zien):\n- strategische keuze 77");
});
