import { expect, test } from "bun:test";
import { createDatabase } from "../../src/db/index";
import { ConfigService } from "../../src/lib/config";
import { isPanel, panelMessage } from "../../src/lib/panels";
import { renderPlan } from "../../src/server/render";
import { applyPlan, planFor } from "../../src/server/apply";
import { defineServer, type ServerSpec, type PostButtonSpec, validateSpec } from "../../src/server/spec";
import { FakeDiscord } from "../helpers/fake-discord";

const spec = (buttons?: PostButtonSpec[], over: Partial<ServerSpec> = {}): ServerSpec =>
  defineServer({
    name: "t",
    dir: import.meta.dir,
    guild: {},
    everyone: { permissions: [] },
    roles: [],
    channels: [{ key: "help", type: "text", name: "help" }],
    automod: [],
    posts: [{ key: "help", channel: "help", file: "fixture/rules.md", ...(buttons ? { buttons } : {}) }],
    bot: {},
    ...over,
  });

function env(s = spec(), f = new FakeDiscord()) {
  const db = createDatabase(":memory:");
  return { f, api: f, db, config: new ConfigService(db), guildId: f.guildId, spec: s, reason: "test" };
}

test("validates post buttons: counts, labels, actions, urls, styles and panels", () => {
  const ok: PostButtonSpec[] = [
    { label: "Search docs", action: "docs_search" },
    { label: "Open ticket", action: "ticket_open", style: "success" },
    { label: "Help", url: "https://medius.k4tech.net/guide/help" },
  ];
  expect(validateSpec(spec(ok))).toEqual([]);
  expect(validateSpec(spec([]))).toEqual(['post "help": buttons needs 1 to 5 entries']);
  expect(validateSpec(spec([{ label: "", action: "docs_search" }]))).toEqual(['post "help": a button label must be 1 to 80 characters']);
  expect(validateSpec(spec([{ label: "X", action: "bogus" as never }]))).toEqual(['post "help": unknown button action "bogus"']);
  expect(validateSpec(spec([{ label: "X", action: "docs_search", style: "weird" as never }]))).toEqual(['post "help": unknown button style "weird"']);
  expect(validateSpec(spec([{ label: "X", url: "ftp://x" }]))).toEqual(['post "help": a button url must be http or https']);
  expect(validateSpec(spec([{ label: "X", url: "not a url" }]))).toEqual(['post "help": a button url is invalid']);
  expect(validateSpec(spec([{ label: "X", action: "docs_search", url: "https://x" } as never]))).toEqual(['post "help": a button needs exactly one of action or url']);
  expect(validateSpec(spec(undefined, { posts: [{ key: "p", channel: "help", panel: "ticket", buttons: ok }] }))).toEqual(['post "p": a panel takes no buttons']);
});

test("posts buttons, edits changed buttons, removes them when dropped, and plans clean", async () => {
  const e = env(spec([{ label: "Search docs", action: "docs_search" }, { label: "Help", url: "https://medius.k4tech.net/guide/help" }]));
  expect((await applyPlan(e, await planFor(e, false))).failed).toBeNull();
  const channel = e.f.channels.find((c) => c.name === "help")!;
  const msg = e.f.messages.find((m) => m.channel_id === channel.id)!;
  expect(msg.components).toEqual([
    {
      type: 1,
      components: [
        { type: 2, style: 1, label: "Search docs", custom_id: "docs_search" },
        { type: 2, style: 5, label: "Help", url: "https://medius.k4tech.net/guide/help" },
      ],
    },
  ]);
  expect((await planFor(e, false)).ops).toEqual([]);

  const changed = env(spec([{ label: "Open ticket", action: "ticket_open", style: "success" }]), e.f);
  const shared = { ...changed, db: e.db, config: e.config };
  const plan = await planFor(shared, false);
  expect(plan.ops.some((o) => o.t === "post.edit")).toBe(true);
  await applyPlan(shared, plan);
  expect(e.f.messages.find((m) => m.channel_id === channel.id)!.components).toEqual([
    { type: 1, components: [{ type: 2, style: 3, label: "Open ticket", custom_id: "ticket_open" }] },
  ]);
  expect((await planFor(shared, false)).ops).toEqual([]);

  const removed = env(spec(undefined), e.f);
  const shared2 = { ...removed, db: e.db, config: e.config };
  await applyPlan(shared2, await planFor(shared2, false));
  expect(e.f.messages.find((m) => m.channel_id === channel.id)!.components).toEqual([]);
  expect((await planFor(shared2, false)).ops).toEqual([]);
});

test("the ticket panel has Search docs and Open Ticket buttons and finds a panel with either", () => {
  const m = panelMessage("ticket", "hi");
  expect(m.components[0]!.components.map((b) => (b as { custom_id?: string }).custom_id)).toEqual(["docs_search", "ticket_open"]);
  expect(isPanel("ticket", { embeds: m.embeds, components: [{ components: [{ custom_id: "ticket_open" }] }] })).toBe(true);
  expect(isPanel("ticket", { embeds: m.embeds, components: [{ components: [{ custom_id: "docs_search" }] }] })).toBe(true);
});

test("buttons and a role menu together cannot exceed five action rows", () => {
  const questions = Array.from({ length: 5 }, (_, i) => ({
    key: `q${i}`,
    title: `Question ${i}`,
    options: [{ role: "r", label: "Role" }],
  }));
  const withMenu = spec([{ label: "Search docs", action: "docs_search" }], {
    roles: [{ key: "r", name: "Role", permissions: [] }],
    menus: [{ key: "m", questions }],
    posts: [{ key: "help", channel: "help", file: "fixture/rules.md", menu: "m", buttons: [{ label: "Search docs", action: "docs_search" }] }],
  });
  expect(validateSpec(withMenu)).toEqual(['post "help": menus and buttons need at most 5 action rows']);
});

test("a button-only post is summarised as buttons, not a role menu", async () => {
  const e = env(spec([{ label: "Search docs", action: "docs_search" }]));
  const plan = await planFor(e, false);
  const rendered = renderPlan(plan, e.spec);
  expect(rendered).toContain("+ help, part 1");
  expect(rendered).toContain("with 1 button");
  expect(rendered).not.toContain("role menu");
});
