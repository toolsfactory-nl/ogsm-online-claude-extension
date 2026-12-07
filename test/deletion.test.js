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

const json = (status, body) => ({ status, body: JSON.stringify(body) });

// Answers GETs from the fixtures above; any other method is recorded and refused.
function server() {
  const calls = [];
  const fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    calls.push({ method: init.method, path: pathname, query: searchParams.toString() });
    const path = pathname.replace(/^\/api\/v3\//, "");
    let answer;
    if (init.method === "GET") {
      const index = { "ogsm_canvases.json": CANVASES, "goals.json": GOALS, "actions.json": ACTIONS }[path] ?? [];
      answer = json(200, { data: index, meta: { next_page: null } });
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
  assert.ok(calls.every((c) => c.method === "GET"));
});

test("English environment gets the English message", async () => {
  const { call } = server();
  const { data } = await call({ cards: [{ kind: "action", id: 501 }], language: "en" });
  assert.equal(data.message, `${EN_HEADER}\n- Enquête versturen (action, Toolsfactory 2027): https://klant.ogsm.online/ogsm/relations/cccc-501-3`);
});

test("an unknown id is reported as not found", async () => {
  const { call, calls } = server();
  const { isError, data } = await call({ cards: [{ kind: "goal", id: 999 }] });
  assert.ok(calls.every((c) => c.method === "GET"));
  assert.ok(!isError);
  assert.deepEqual(data.not_deleted, []);
  assert.deepEqual(data.not_found, [{ id: 999, kind: "goal", reason: "not_found" }]);
  assert.equal(data.message, "Deze onderdelen heb ik niet gevonden (ze bestaan niet of je mag ze niet zien):\n- doelstelling 999");
});

test("bad input is refused before any request", async () => {
  for (const args of [{ cards: [] }, { cards: [{ kind: "label", id: 1 }] }, { cards: [{ kind: "goal", id: 0 }] }, { cards: [{ kind: "goal", id: 1 }], canvas_id: -1 }]) {
    const { call, calls } = server();
    const result = await call(args);
    assert.ok(result.isError, JSON.stringify(args));
    assert.equal(calls.length, 0);
  }
});

test("Dutch kind labels follow the app: a strategy is a strategische keuze", async () => {
  const { call } = server();
  const { data } = await call({ cards: [{ kind: "strategy", id: 77 }] });
  assert.equal(data.message, "Deze onderdelen heb ik niet gevonden (ze bestaan niet of je mag ze niet zien):\n- strategische keuze 77");
});

test("only GET requests are ever sent: indexes and canvases, never a DELETE", async () => {
  const { call, calls } = server();
  await call({ cards: [{ kind: "goal", id: 301 }, { kind: "action", id: 501 }, { kind: "goal", id: 999 }] });
  assert.ok(calls.every((c) => c.method === "GET"));
  assert.deepEqual([...new Set(calls.map((c) => c.path))].sort(), [
    "/api/v3/actions.json",
    "/api/v3/goals.json",
    "/api/v3/ogsm_canvases.json",
  ]);
});
