// SPDX-License-Identifier: GPL-3.0-or-later
// View behaviour over the mocked IPC: each view calls the right command
// with the right (snake_case) arguments and renders structured results.
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { VIEWS, useUi, type ViewId } from "../app/store";
import { game, experimentalGame, mod } from "../mock/fixtures";
import type { Handler } from "../mock/fake";
import { setup } from "../test/harness";
import { installTarget } from "./Requirements";
import { demoPreview } from "../mock/loaders";
import type { UpdateReport } from "../ipc/types";
import { modsUpdatedMsg } from "./Overview";

async function open(view: ViewId, handlers: Record<string, Handler> = {}, games = [game()]) {
  const env = await setup(handlers, games);
  env.renderApp();
  act(() => useUi.getState().setView(view));
  return { ...env, user: userEvent.setup() };
}

describe("Overview", () => {
  // Fails when the old games list comes back on Overview (games live in the Games library now).
  it("has no games list; cards are about the active game", async () => {
    await open("overview", {}, [game(), experimentalGame({ active: false })]);
    const main = screen.getByRole("main");
    expect(await within(main).findByRole("heading", { level: 2, name: "Skyrim Special Edition" })).toBeInTheDocument();
    expect(within(main).queryByText("Cyberpunk 2077")).toBeNull();
    expect(within(main).queryByRole("button", { name: "Use" })).toBeNull();
    for (const card of ["Mods", "Requirements", "Plugins"]) expect(within(main).getByRole("region", { name: card })).toBeInTheDocument();
  });

  // Fails when Play does not call game_launch, or is offered without a Steam app id.
  it("Play launches the game through game_launch; disabled without an app id", async () => {
    const { t, user } = await open("overview", { game_launch: () => ({ appid: 489830, deployed: false }) });
    await user.click(await screen.findByRole("button", { name: "Play" }));
    await waitFor(() => expect(t.callsOf("game_launch")).toEqual([{ game: null }]));
    expect(await screen.findByText("Starting the game through Steam")).toBeInTheDocument();
  });

  it("Play is disabled without a Steam app id", async () => {
    await open("overview", {}, [game({ appid: null })]);
    expect(await screen.findByRole("button", { name: "Play" })).toBeDisabled();
    expect(screen.getByText(/No Steam app id/)).toBeInTheDocument();
  });

  // Fails when a deploy done by Play (pending changes) leaves the "deploy due" state set.
  it("Play that deployed first clears the deploy-due state", async () => {
    const env = await open("overview", { game_launch: () => ({ appid: 489830, deployed: true }) });
    act(() => useUi.getState().markDeployDue("skyrimspecialedition"));
    expect(await screen.findByText(/Play asks to deploy them first/)).toBeInTheDocument();
    await env.user.click(screen.getByRole("button", { name: "Play" }));
    await waitFor(() => expect(useUi.getState().deployDue).toEqual({}));
  });

  // Fails when summary counts are computed from the wrong fields (enabled, deps status/acked, plugins).
  it("summarises mods, requirements and plugins", async () => {
    await open("overview", {
      mods_list: () => ({
        mods: [mod({ name: "A" }), mod({ name: "B", enabled: false }), mod({ name: "C" })],
        changed_since_deploy: true,
      }),
      deps: () => [
        { status: "missing", key: "a", name: "A", hint: "", urls: [], by: [], detail: "", acked: false, action: null },
        { status: "disabled", key: "b", name: "B", hint: "", urls: [], by: [], detail: "", acked: false, action: null },
        { status: "external", key: "c", name: "C", hint: "", urls: [], by: [], detail: "", acked: true, action: null },
        { status: "external", key: "d", name: "D", hint: "", urls: [], by: [], detail: "", acked: false, action: null },
        { status: "ok", key: "e", name: "E", hint: "", urls: [], by: [], detail: "", acked: false, action: null },
      ],
      plugins_list: () => [
        { name: "Skyrim.esm", active: true, managed: false },
        { name: "a.esp", active: true, managed: true },
        { name: "b.esp", active: false, managed: true },
      ],
    });
    const mods = await screen.findByRole("region", { name: "Mods" });
    await waitFor(() => expect(mods).toHaveTextContent("3installed2enabled"));
    expect(mods).toHaveTextContent("Changes since the last deploy");
    const reqs = screen.getByRole("region", { name: "Requirements" });
    await waitFor(() => expect(reqs).toHaveTextContent("3missing2ok"));
    expect(reqs).toHaveTextContent("Includes 1 external tool to check by hand");
    const plugins = screen.getByRole("region", { name: "Plugins" });
    await waitFor(() => expect(plugins).toHaveTextContent("2active3in plugins.txt"));
    await userEvent.setup().click(within(reqs).getByRole("button", { name: "Open Requirements" }));
    expect(useUi.getState().view).toBe("requirements");
  });

  // Fails when the plugins card queries plugins_list for a game without plugins.txt (it rejects).
  it("hides the plugins card for non-Bethesda games", async () => {
    const { t } = await open("overview", {}, [experimentalGame()]);
    await screen.findByRole("region", { name: "Mods" });
    expect(screen.queryByRole("region", { name: "Plugins" })).toBeNull();
    expect(t.callsOf("plugins_list")).toEqual([]);
  });

  // Fails when the no-game state does not lead back to the Games view (where games are added).
  it("empty state points back to Games", async () => {
    const { user } = await open("overview", {}, []);
    await screen.findByRole("heading", { name: "No game yet" });
    await user.click(within(screen.getByRole("main")).getByRole("button", { name: "Go to Games" }));
    expect(await screen.findByRole("main", { name: "Games" })).toBeInTheDocument();
    expect(document.activeElement).toHaveAttribute("data-tab", "games");
    expect(within(screen.getByRole("main")).getByRole("button", { name: "Add game" })).toBeInTheDocument();
  });

  describe("Update mods", () => {
    const report = (o: Partial<UpdateReport> = {}): UpdateReport => ({ checked: 2, fetched: 2, stopped_early: false, updates: [], installed: 0, ...o });
    const modsCard = () => screen.findByRole("region", { name: "Mods" });
    // An update entry as the backend reports it (installed ones stay in `updates`).
    const upd = (name: string, pinned = false) =>
      ({ mod: mod({ name }), file: { file_id: 1, name: "f", version: "2" }, pinned }) as unknown as UpdateReport["updates"][number];

    // Fails when the button installs another game's updates, skips the fresh Nexus check, a second press during
    // the run starts a second run, or installed entries left in `updates` are reported as pinned.
    it("installs the shown game's updates once and reports the count", async () => {
      let finish!: (r: UpdateReport) => void;
      const { t, user } = await open("overview", {
        mods_list: () => ({ mods: [mod({ name: "A" })], changed_since_deploy: false }),
        updates_install: () => new Promise<UpdateReport>((res) => (finish = res)),
      });
      const btn = await within(await modsCard()).findByRole("button", { name: "Update mods" });
      await user.click(btn);
      await waitFor(() => expect(btn).toHaveAttribute("aria-busy", "true"));
      await user.click(btn);
      expect(t.callsOf("updates_install")).toEqual([{ game: "skyrimspecialedition", all: false, refresh: true }]);
      await act(async () => finish(report({ installed: 2, updates: [upd("A"), upd("B"), upd("C", true)] })));
      await waitFor(() =>
        expect(useUi.getState().toast).toMatchObject({ tone: "success", text: "Updated", detail: "2 updates installed · 1 pinned mod not updated" }),
      );
      expect(btn).not.toHaveAttribute("aria-busy");
    });

    // Fails when nothing to install reads as an update, or pinned leftovers read as "all up to date".
    it("says up to date, or names pinned updates left", async () => {
      const { user } = await open("overview", {
        mods_list: () => ({ mods: [mod({ name: "A" })], changed_since_deploy: false }),
        updates_install: () => report(),
      });
      const btn = await within(await modsCard()).findByRole("button", { name: "Update mods" });
      await user.click(btn);
      await waitFor(() => expect(useUi.getState().toast).toMatchObject({ tone: "info", text: "No updates", detail: "All mods are up to date" }));
      expect(modsUpdatedMsg(report({ updates: [upd("A", true)] }))).toEqual({
        title: "Nothing installed",
        detail: "1 pinned mod not updated",
      });
    });

    // Fails when failed downloads (or loader updates left waiting) read as pinned or as "all up to date".
    it("names updates that were found but not installed", () => {
      expect(modsUpdatedMsg(report({ updates: [upd("A"), upd("B")] }))).toEqual({
        title: "Nothing installed",
        detail: "2 not installed (see log)",
      });
      expect(modsUpdatedMsg(report({ installed: 1, updates: [upd("A"), upd("B"), upd("C", true)] }))).toEqual({
        title: "Updated",
        detail: "1 update installed · 1 pinned mod not updated · 1 not installed (see log)",
      });
    });

    // Fails when a game with no Nexus mods (nothing checked) reads as "all up to date".
    it("says nothing was checked when no mod comes from Nexus", () => {
      expect(modsUpdatedMsg(report({ checked: 0, fetched: 0 }))).toEqual({ title: "No updates", detail: "No Nexus mods to check" });
    });

    // Fails when a backend error (e.g. no Nexus login) finishes silently.
    it("reports a failure", async () => {
      const { user } = await open("overview", {
        mods_list: () => ({ mods: [mod({ name: "A" })], changed_since_deploy: false }),
        updates_install: () => {
          throw { message: "not logged in to Nexus" };
        },
      });
      await user.click(await within(await modsCard()).findByRole("button", { name: "Update mods" }));
      await waitFor(() => expect(useUi.getState().toast).toMatchObject({ tone: "error", text: "Failed", detail: "Update mods · not logged in to Nexus" }));
    });

    // Fails when a game without mods runs a Nexus check, or the button is natively disabled (pad focus drops).
    it("is inactive with a visible reason when the game has no mods", async () => {
      const { t, user } = await open("overview", { mods_list: () => ({ mods: [], changed_since_deploy: false }) });
      const card = await modsCard();
      await waitFor(() => expect(within(card).getByRole("button", { name: "Update mods" })).toHaveAttribute("aria-disabled", "true"));
      const btn = within(card).getByRole("button", { name: "Update mods" });
      expect(btn).not.toBeDisabled();
      expect(btn).toHaveAccessibleDescription("No mods to update");
      await user.click(btn);
      expect(t.callsOf("updates_install")).toHaveLength(0);
    });
  });

  it("Purge is a single click (the backend confirms through a prompt)", async () => {
    const { t, user } = await open("overview", { purge: () => null });
    await user.click(await screen.findByRole("button", { name: "Purge" }));
    await waitFor(() => expect(t.callsOf("purge")).toHaveLength(1));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("Mods", () => {
  // D1: fails when arrows send core up/down (priority direction), which moves the row the opposite way on screen.
  it("arrows move rows in screen direction", async () => {
    const [a, b, c] = [mod({ name: "A", position: 1 }), mod({ name: "B", position: 2 }), mod({ name: "C", position: 3 })];
    const { t, user } = await open("mods", {
      mods_list: () => ({ mods: [a, b, c], changed_since_deploy: false }),
      mod_move: () => ({ uid: a.uid, from: 1, to: 2, of: 3, after: { deployed: null, needs_deploy: false } }),
    });
    expect(await screen.findByRole("button", { name: "Move A up" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Move C down" })).toHaveAttribute("aria-disabled", "true");
    await user.click(screen.getByRole("button", { name: "Move A down" }));
    // after B == position 2
    await waitFor(() =>
      expect(t.callsOf("mod_move")).toEqual([expect.objectContaining({ reference: a.uid, spec: "after", arg: b.uid })]),
    );
  });

  // D3/D4: fails when a filtered list moves past hidden mods' slots blindly or enables arrows by full-list position.
  it("under a filter, arrows follow the visible neighbors", async () => {
    const ms = ["Alpha", "Bravo", "Alpine", "Delta"].map((name, k) => mod({ name, position: k + 1 }));
    const { t, user } = await open("mods", {
      mods_list: () => ({ mods: ms, changed_since_deploy: false }),
      mod_move: () => ({ uid: ms[2].uid, from: 3, to: 1, of: 4, after: { deployed: null, needs_deploy: false } }),
    });
    await user.type(await screen.findByRole("searchbox", { name: "Search mods" }), "Alp");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Move Bravo up" })).toBeNull());
    // Alpine is #3 of 4 but last of the visible rows.
    expect(screen.getByRole("button", { name: "Move Alpine down" })).toHaveAttribute("aria-disabled", "true");
    await user.click(screen.getByRole("button", { name: "Move Alpine up" }));
    await waitFor(() =>
      expect(t.callsOf("mod_move")).toEqual([expect.objectContaining({ reference: ms[2].uid, spec: "before", arg: ms[0].uid })]),
    );
  });

  it("conflict view lists file conflicts with the winner", async () => {
    const m = (id: number, name: string) => ({ id, uid: `u${id}`, name, priority: id });
    const { user } = await open("mods", {
      conflicts: () => ({ files: [{ rel_path: "textures/sky.dds", winner: m(2, "B"), losers: [m(1, "A")], plugin: false }], plugins: [] }),
    });
    await user.click(await screen.findByRole("tab", { name: "Conflicts" }));
    const list = await screen.findByRole("list", { name: "File conflicts" });
    expect(list).toHaveTextContent("textures/sky.dds");
    expect(list).toHaveTextContent("B wins over A");
  });
});

const hit = (modId: number, o: Record<string, unknown> = {}) => ({
  modId,
  name: `Mod ${modId}`,
  author: "a",
  version: "1",
  summary: null,
  downloads: 1,
  endorsements: 1,
  thumbnailUrl: null,
  category: null,
  updatedAt: null,
  installed: false,
  ...o,
});
const coll = (slug: string, o: Record<string, unknown> = {}) => ({
  slug,
  name: `Coll ${slug}`,
  summary: null,
  author: "c",
  category: null,
  endorsements: 1,
  downloads: 1,
  revision: 3,
  mod_count: 10,
  total_size: 1,
  image_url: null,
  installed_revision: null,
  ...o,
});

describe("Browse", () => {
  // Fails when Browse does not open on the top mods of all time, or a control (kind, period, sort, words)
  // does not reach the request.
  it("lists top mods of all time, and each control changes the request", async () => {
    const { t, user } = await open("browse", {
      browse: (a) => {
        const r = (a as { request: { kind: string } }).request;
        return r.kind === "mods" ? { kind: "mods", total: 1, mods: [hit(7)] } : { kind: "collections", total: 1, collections: [coll("abc")] };
      },
    });
    expect(await screen.findByText("Mod 7")).toBeInTheDocument();
    const req = () => (t.callsOf("browse").at(-1) as { request: Record<string, unknown> }).request;
    expect(req()).toEqual({ kind: "mods", period: "all", sort: "endorsements", text: "", offset: 0 });
    await user.click(screen.getByRole("button", { name: "Month" }));
    await waitFor(() => expect(req()).toMatchObject({ period: "month" }));
    await user.click(screen.getByRole("button", { name: /Sort/ }));
    await user.click(await screen.findByRole("option", { name: "Newest" }));
    await waitFor(() => expect(req()).toMatchObject({ sort: "newest" }));
    await user.type(screen.getByRole("searchbox", { name: "Search" }), "sky ui{Enter}");
    await waitFor(() => expect(req()).toMatchObject({ text: "sky ui" }));
    await user.click(within(screen.getByRole("group", { name: "Show" })).getByRole("button", { name: "Collections" }));
    expect(await screen.findByText("Coll abc")).toBeInTheDocument();
    expect(req()).toEqual({ kind: "collections", period: "month", sort: "newest", text: "sky ui", offset: 0 });
  });

  // Paging (Previous/Next by offset) is covered in browse.test.tsx.

  // Fails when a card's dialog installs the wrong thing: a mod by its Nexus id with the wizard, a new collection by
  // slug (optional mods asked), an installed one behind the latest revision by update; installed cards are badged.
  it("card dialogs install mods and collections, update stale collections, and installed cards say Installed", async () => {
    const { t, user } = await open("browse", {
      browse: (a) =>
        (a as { request: { kind: string } }).request.kind === "mods"
          ? { kind: "mods", total: 2, mods: [hit(7), hit(8, { installed: true })] }
          : {
              kind: "collections",
              total: 3,
              collections: [coll("new"), coll("old", { installed_revision: 2 }), coll("cur", { installed_revision: 3 })],
            },
      install: () => ({ game: "skyrimspecialedition", installed: { mod_id: 1, uid: "u", name: "Mod 7", files: 2, size: 1, fomod_found: false, replaced: null, warnings: [] }, collection: null, after: { deployed: null, needs_deploy: true } }),
      collection_install: () => ({ game: "skyrimspecialedition", slug: "new", revision: 3, cancelled: false, up_to_date: false, download_only: false, installed: 10, present: 0, failed: [], removed: 0, deployed: null }),
      collection_update: () => ({ game: "skyrimspecialedition", slug: "old", revision: 3, cancelled: false, up_to_date: false, download_only: false, installed: 1, present: 9, failed: [], removed: 0, deployed: null }),
    });
    const inDialog = async (card: string, action: string) => {
      await user.click(await screen.findByRole("button", { name: card }));
      const dlg = await screen.findByRole("dialog", { name: card });
      await user.click(within(dlg).getByRole("button", { name: action }));
      return dlg;
    };
    await inDialog("Mod 7", "Install Mod 7");
    await waitFor(() => expect(t.callsOf("install")).toEqual([expect.objectContaining({ target: "7", fomod: "ask" })]));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const mods = screen.getByRole("list", { name: "Mods" });
    expect(within(mods).getAllByText("Installed")).toHaveLength(1);

    await user.click(within(screen.getByRole("group", { name: "Show" })).getByRole("button", { name: "Collections" }));
    await inDialog("Coll new", "Install Coll new");
    await waitFor(() => expect(t.callsOf("collection_install")).toEqual([expect.objectContaining({ reference: "new", optional: "ask" })]));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await inDialog("Coll old", "Update Coll old");
    await waitFor(() => expect(t.callsOf("collection_update")).toEqual([expect.objectContaining({ reference: "old" })]));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const cols = screen.getByRole("list", { name: "Collections" });
    // "old" (behind) and "cur" are both installed.
    expect(within(cols).getAllByText("Installed")).toHaveLength(2);
  });

  // Fails when a game without a Nexus domain asks Nexus anyway (the backend would refuse).
  it("does not query Nexus for a game that is not linked to it", async () => {
    const { t } = await open("browse", {}, [game({ nexus_domain: null })]);
    expect(await screen.findByText(/not linked to a Nexus Mods game/)).toBeInTheDocument();
    // What to do instead (pick another game), and no filters that would change nothing.
    expect(screen.getByRole("button", { name: "Go to Games" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Show" })).toBeNull();
    expect(t.callsOf("browse")).toEqual([]);
  });

  // Fails when a Browse card picture loses its ratio (mods 16:9, collections 4:5), is stretched instead of
  // cropped, or the monogram fallback takes a different box than the picture (the grid shifts as pictures load);
  // or when collection tiles stop being horizontal 2-up cards, or mod tiles stop being vertical 3-up cards.
  it("card pictures are 16:9 for mods and 4:5 for collections, image or monogram", async () => {
    const JPEG = "data:image/jpeg;base64,AAAA";
    const { user } = await open("browse", {
      browse: (a) =>
        (a as { request: { kind: string } }).request.kind === "mods"
          ? { kind: "mods", total: 2, mods: [hit(7, { thumbnailUrl: "https://x/7.jpg" }), hit(8)] }
          : { kind: "collections", total: 2, collections: [coll("art", { image_url: "https://x/c.jpg" }), coll("plain")] },
      picture: () => JPEG,
    });
    const ratio = async (list: string, aspect: RegExp, width: RegExp) => {
      const ul = await screen.findByRole("list", { name: list });
      const img = await within(ul).findByTestId("picture");
      const mono = within(ul).getByTestId("picture-monogram");
      for (const el of [img, mono]) {
        expect(el.className).toMatch(aspect);
        expect(el.className).toMatch(width);
        expect(el.className).toMatch(/\bshrink-0\b/);
        // Nested inside the tile's padding: the tile's rounded-card-lg minus its p-3.
        expect(el.className).toMatch(/\brounded-inset\b/);
      }
      expect(img.className).toMatch(/\bobject-cover\b/);
      // The monogram takes exactly the picture's box.
      expect(mono.className.replace(/^.*?(?=aspect-)/, "")).toBe(img.className.replace(/^.*?(?=aspect-)/, ""));
      return { ul, img };
    };
    const mods = await ratio("Mods", /\baspect-video\b/, /\bw-full\b/);
    expect(mods.ul.className).toMatch(/\bsm:grid-cols-2\b/);
    expect(mods.ul.className).toMatch(/\bxl:grid-cols-3\b/);
    expect(mods.img.closest("button")!.className).toMatch(/\bflex-col\b/);
    await user.click(within(screen.getByRole("group", { name: "Show" })).getByRole("button", { name: "Collections" }));
    // Collections: a fixed portrait column beside the text (as wide as a mod picture is tall), not the tile's width.
    const colls = await ratio("Collections", /\baspect-\[4\/5\]/, /\bw-\[calc\(/);
    expect(colls.img.className).not.toMatch(/\baspect-video\b|\bw-full\b/);
    expect(colls.ul.className).toMatch(/\bsm:grid-cols-2\b/);
    expect(colls.ul.className).not.toMatch(/xl:grid-cols-3/);
    expect(colls.img.closest("button")!.className).toMatch(/\bflex-row\b/);
    // Fails when the row's default align-items: stretch pulls the picture to the text column's height (taller
    // than 4:5): image and monogram must opt out of the stretch.
    for (const el of [colls.img, within(colls.ul).getByTestId("picture-monogram")]) expect(el.className).toMatch(/\bself-start\b/);
    expect(mods.img.className).not.toMatch(/\bself-start\b/);
  });
});

describe("Collections", () => {
  it("looks up a collection and installs that revision", async () => {
    const { t, user } = await open("collections", {
      collection_info: () => ({
        game: "skyrimspecialedition",
        slug: "abc123",
        revision: {
          name: "Lorerim",
          author: "x",
          game_name: "Skyrim SE",
          number: 4,
          status: "published",
          latest: 4,
          mod_count: 10,
          optional_count: 2,
          total_size: 100,
          summary: "",
          url: "",
        },
        installed: null,
        update_available: null,
      }),
      collection_install: () => ({
        game: "skyrimspecialedition",
        slug: "abc123",
        revision: 4,
        cancelled: false,
        download_only: false,
        installed: 10,
        present: 0,
        failed: [],
        removed: 0,
        up_to_date: false,
        deployed: null,
      }),
    });
    await user.type(await screen.findByLabelText(/Collection URL/), "abc123");
    await user.click(screen.getByRole("button", { name: "Look up" }));
    await user.click(await screen.findByRole("button", { name: "Install collection" }));
    await waitFor(() => expect(t.callsOf("collection_install")).toHaveLength(1));
    expect(t.callsOf("collection_install")[0]).toMatchObject({ reference: "abc123", revision: 4, optional: "ask", deploy: true });
  });
});

describe("Requirements", () => {
  it("groups by status, installs missing ones and acknowledges external tools", async () => {
    const { t, user } = await open("requirements", {
      deps: () => [
        { status: "missing", key: "skse", name: "SKSE64", hint: "install 30379", urls: [], by: ["SkyUI"], detail: "", acked: false, action: null },
        { status: "external", key: "loader", name: "Loader", hint: "", urls: [], by: [], detail: "", acked: false, action: null },
      ],
      deps_ack: () => ({}),
      install: () => ({ game: null, installed: null, collection: null, after: { deployed: null, needs_deploy: false } }),
    });
    const missing = (await screen.findByRole("heading", { name: /Missing/ })).closest("section")!;
    await user.click(within(missing).getByRole("button", { name: "Install" }));
    await waitFor(() => expect(t.callsOf("install")[0]).toMatchObject({ target: "30379" }));
    await user.click(screen.getByRole("button", { name: "I have it" }));
    await waitFor(() => expect(t.callsOf("deps_ack")).toEqual([{ game: null, name: "loader" }]));
  });

  const melon = {
    status: "missing", key: "tool:melonloader", name: "MelonLoader", hint: "", urls: ["https://melonwiki.xyz"], by: ["Mod A"],
    detail: "", acked: false, action: { kind: "install_loader", loader_key: "melonloader" },
  };

  // Fails when the loader action is ignored, sends an archive, or the preview never reaches the consent dialog.
  it("Install on an install_loader row previews that loader with no archive and opens the consent dialog", async () => {
    const { t, user } = await open("requirements", {
      deps: () => [melon],
      loader_preview: () => demoPreview({ loader_key: "melonloader" }),
    });
    const row = (await screen.findByRole("heading", { name: "MelonLoader" })).closest("li")!;
    // An empty hint must not print a fake CLI fix.
    expect(within(row).queryByText(/fix: vessel/)).toBeNull();
    await user.click(within(row).getByRole("button", { name: "Install MelonLoader" }));
    await waitFor(() => expect(t.callsOf("loader_preview")).toHaveLength(1));
    expect(t.callsOf("loader_preview")[0]).toMatchObject({ op: "install", loader_key: "melonloader", archive: null, unverified_ack: false });
    expect(t.callsOf("install")).toHaveLength(0);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: /^Install/ })).toBeInTheDocument();
  });

  // Fails when the button is not busy while the preview loads (double runs), or a backend error
  // (no download source, non-Premium Nexus) is swallowed instead of shown on the row.
  it("busy while the preview loads; its error shows on the row", async () => {
    let fail!: (e: unknown) => void;
    const { t, user } = await open("requirements", {
      deps: () => [melon],
      loader_preview: () => new Promise((_, reject) => (fail = reject)),
    });
    const row = (await screen.findByRole("heading", { name: "MelonLoader" })).closest("li")!;
    const btn = within(row).getByRole("button", { name: "Install MelonLoader" });
    await user.click(btn);
    await waitFor(() => expect(btn).toHaveAttribute("aria-busy", "true"));
    await user.click(btn);
    expect(t.callsOf("loader_preview")).toHaveLength(1);
    const msg = "Nexus requires Premium for direct downloads: download MelonLoader with Mod Manager Download on its files page";
    act(() => fail({ message: msg }));
    expect(await within(row).findByText(msg)).toBeInTheDocument();
    expect(btn).not.toHaveAttribute("aria-busy");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("installTarget parses fix hints", () => {
    expect(installTarget("install 123")).toBe("123");
    expect(installTarget("enable foo")).toBeNull();
  });
});

describe("Activity", () => {
  // Fails when a fixed-width column comes back (overflow at 1024 px, dead space at 1920 px):
  // jobs and messages stack by default and share the width 1:2 from xl, in shrinkable tracks.
  it("lays out jobs and messages in fluid columns", async () => {
    await open("activity");
    const cols = await screen.findByTestId("activity-columns");
    expect(cols.className).toMatch(/\bgrid-cols-1\b/);
    expect(cols.className).toMatch(/xl:grid-cols-\[minmax\(0,1fr\)_minmax\(0,2fr\)\]/);
    expect(cols.className).not.toMatch(/\d+px/);
    for (const section of [...cols.children, screen.getByRole("heading", { name: "Vessel log" }).closest("section")!])
      expect(section.className).toMatch(/\bmin-w-0\b/);
  });

  it("shows jobs and streamed messages from events, and the log tail", async () => {
    const { t } = await open("activity", { log_tail: () => ["line one"] });
    act(() => {
      t.emit("vessel:job", { id: 9, kind: "install", state: "started", error: null });
      t.emit("vessel:activity", { job: 9, msg: { level: "info", spans: [{ text: "Extracting", style: "plain" }] }, text: "Extracting" });
    });
    expect(await screen.findByRole("list", { name: "Jobs" })).toHaveTextContent("Install");
    expect(screen.getByRole("list", { name: "Messages" })).toHaveTextContent("Extracting");
    expect(await screen.findByText("line one")).toBeInTheDocument();
  });

  // Fails when the download queue is lost in the move from Browse, or Browse keeps its own copy
  // (and the removed direct-install / nxm forms come back).
  it("shows the download queue; Browse no longer does", async () => {
    const row = {
      id: 4, game: "skyrimspecialedition", source: "nxm", url: null, nexus_mod_id: 266, nexus_file_id: 1,
      collection_slug: null, collection_revision: null, file_name: "SkyUI.7z", dest_path: null, part_path: null,
      size: 2048, bytes_done: 2048, md5: null, sha256: null, status: "done", error: null, created_at: 0, updated_at: 0,
    };
    const { t } = await open("activity", { downloads_list: () => [row] });
    const list = await screen.findByRole("list", { name: "Downloads" });
    expect(list).toHaveTextContent("SkyUI.7z");
    expect(list).toHaveTextContent("done");
    act(() => useUi.getState().setView("browse"));
    expect(await screen.findByRole("main", { name: "Browse" })).toBeInTheDocument();
    const callsBefore = t.callsOf("downloads_list").length;
    expect(screen.queryByRole("list", { name: "Downloads" })).toBeNull();
    expect(screen.queryByLabelText(/Mod id, Nexus URL/)).toBeNull();
    expect(screen.queryByLabelText("nxm link")).toBeNull();
    expect(t.callsOf("downloads_list")).toHaveLength(callsBefore);
  });
});

describe("view frame", () => {
  // Fails when a view goes back to its own hand-written outer wrapper instead of ViewFrame.
  it.each(VIEWS.map((v) => v.id))("%s renders inside ViewFrame", async (view) => {
    await open(view);
    const content = screen.getByRole("main").firstElementChild!;
    expect(content.firstElementChild).toHaveAttribute("data-view-frame");
  });

  // Fails when a visible page title comes back, or the view loses its accessible name (now <main>'s aria-label).
  it.each(VIEWS.map((v) => [v.id, v.label] as const))("%s has no page title and names <main> %s", async (view, label) => {
    await open(view);
    const main = await screen.findByRole("main", { name: label });
    expect(within(main).queryByRole("heading", { level: 1 })).toBeNull();
    expect(within(main).queryByText(label, { selector: "h1, .eyebrow" })).toBeNull();
    // No eyebrow or intro line left in the view header (e.g. the game name, Mods' priority line).
    expect(main.querySelector("[data-view-frame] > header .eyebrow")).toBeNull();
    expect(main.querySelector("[data-view-frame] > header .text-lead")).toBeNull();
  });

  // Fails when a view's search bar leaves the centered slot of its header row.
  it.each(["games", "browse"] as const)("%s centers its search bar in the header", async (view) => {
    await open(view);
    const search = await within(screen.getByRole("main")).findByRole("search");
    expect(search.parentElement!.className).toMatch(/\bjustify-self-center\b/);
    expect(search.closest("header")).not.toBeNull();
  });
});

describe("Verify result goes to the toast (T10)", () => {
  // Fails when Verify's summary or issue list renders inline on Overview again, the toast loses the summary
  // or the first issue, or the full issue list is dropped instead of logged to Activity.
  it("issues: warn toast with the first issue; every issue in Activity; nothing inline", async () => {
    const issues = [
      { target: "game_dir", rel_path: "Data/a.esp", method: "symlink", kind: "missing" },
      { target: "game_dir", rel_path: "Data/b.esp", method: "symlink", kind: "modified" },
    ];
    const { user } = await open("overview", { verify: () => ({ intact: 18, issues, interrupted: false }) });
    await user.click(await within(screen.getByRole("main")).findByRole("button", { name: "Verify" }));
    await waitFor(() =>
      expect(useUi.getState().toast).toMatchObject({
        tone: "warn",
        text: "Issues found",
        detail: "2 issues · 18 intact · missing: Data/a.esp +1 more · see Activity",
      }),
    );
    const main = screen.getByRole("main");
    expect(within(main).queryByText(/Data\/a\.esp|files intact/)).toBeNull();
    expect(within(main).queryByRole("status")).toBeNull();
    const logged = useUi.getState().activity.map((a) => a.text);
    expect(logged).toEqual(expect.arrayContaining(["Verify: missing: Data/a.esp", "Verify: modified: Data/b.esp"]));
  });

  it("clean: success toast, nothing logged", async () => {
    const { user } = await open("overview", { verify: () => ({ intact: 5, issues: [], interrupted: false }) });
    await user.click(await within(screen.getByRole("main")).findByRole("button", { name: "Verify" }));
    await waitFor(() => expect(useUi.getState().toast).toMatchObject({ tone: "success", text: "Verified", detail: "5 files · all intact" }));
    expect(useUi.getState().activity.some((a) => a.text.startsWith("Verify:"))).toBe(false);
  });
});
