// End-to-end tests against a real Zen in a throwaway profile.
// Opt in with ZEN_CLI_E2E=1 npm test. Zen must be installed; the user's own profile is never touched.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "./serve.mjs";
import { zenHolder, quitZen, platformPaths } from "../bin/zen-cli.mjs";

const RUN = process.env.ZEN_CLI_E2E === "1";
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "zen-cli.mjs");
const PORT = 9555;
const dir = RUN ? mkdtempSync(join(tmpdir(), "zen-cli-e2e-")) : "";
const profile = join(dir, "profile");
const env = { ...process.env, ZEN_CLI_PROFILE: profile, ZEN_CLI_PORT: String(PORT), CLAUDE_CONFIG_DIR: join(dir, "claude") };
let servers = [];

function zen(...args) {
  return new Promise(res => execFile(process.execPath, [CLI, ...args], { env, timeout: 90_000 }, (err, stdout, stderr) => res({ code: err ? err.code ?? 1 : 0, out: (stdout + stderr).trim() })));
}
async function ok(...args) {
  const r = await zen(...args);
  assert.equal(r.code, 0, `zen-cli ${args.join(" ")} failed: ${r.out}`);
  return r.out;
}
function ref(outline, pattern) {
  const line = outline.split("\n").find(l => /^\s*e\d+ /.test(l) && pattern.test(l));
  assert.ok(line, `no element matching ${pattern} in:\n${outline}`);
  return line.trim().split(" ")[0];
}

before(async () => {
  if (!RUN) return;
  const { mkdirSync } = await import("node:fs");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "user.js"), 'user_pref("browser.shell.checkDefaultBrowser", false);\nuser_pref("browser.warnOnQuit", false);\n');
  servers = [await serve(8501), await serve(8502)];
});

after(async () => {
  if (!RUN) return;
  const pid = await zenHolder(profile);
  if (pid) await quitZen(pid, profile);
  for (const s of servers) s.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(platformPaths().tabsFile(PORT), { force: true });
  rmSync(platformPaths().foldersFile(PORT), { force: true });
});

test("full flow", { skip: !RUN && "set ZEN_CLI_E2E=1 to run against a real Zen", timeout: 300_000 }, async () => {
  assert.match((await zen("start")).out, /Run zen-cli setup first/);
  assert.match(await ok("setup"), /Safety pref: added/);
  assert.match(await ok("setup"), /Safety pref: already set/);
  assert.match(await ok("start"), /Started Zen on port 9555 with system access/);
  assert.match(await ok("status"), /Safe Browsing: on, popup blocker: on/);

  assert.match(await ok("open", "http://127.0.0.1:8501/page.html?xo=http://127.0.0.1:8502/page2.html", "--new"), /Opened .* in t\d+/);
  assert.ok((await ok("read", "--full")).includes("plain text that compact reads"));
  // Each read of a tab replaces its refs, so act on the latest one.
  let r = await ok("read");
  for (const s of ['textbox "Name"', 'button "Shadow button"', 'button "Frame button"', 'button "Cross button"', 'clickable "Fake button"', "checkbox \"Notifications\" unchecked"]) assert.ok(r.includes(s), s);
  assert.ok(!r.includes("plain text that compact reads"));

  await ok("type", ref(r, /textbox "Name"/), "Ada", "--enter");
  await ok("type", ref(r, /"Birthday"/), "2026-01-02");
  await ok("click", ref(r, /checkbox "Notifications"/));
  await ok("select", ref(r, /select "Country"/), "Netherlands");
  const avatar = join(dir, "avatar.txt");
  writeFileSync(avatar, "hi");
  await ok("upload", ref(r, /file "Avatar"/), avatar);
  await ok("click", ref(r, /"Fake button"/));
  await ok("click", ref(r, /"Shadow button"/));
  await ok("click", ref(r, /"Frame button"/));
  const clicked = await ok("click", ref(r, /button "Confirm"/));
  if (!/confirm dialog opened/.test(clicked)) assert.fail(`${clicked}\nlogs: ${(await zen("js", "logs.join('|')")).out}\nstatus: ${(await zen("status")).out}\ntabs: ${(await zen("tabs")).out}`);
  assert.match((await zen("read")).out, /dialog is open/);
  assert.match(await ok("dialog", "accept"), /Accepted the confirm dialog/);
  const state = JSON.parse(await ok("js", "JSON.stringify({ logs, file: document.getElementById('avatar').files[0]?.name, bday: document.querySelector('[name=bday]').value, country: document.querySelector('[name=country]').value })"));
  assert.deepEqual(state, { logs: ["submitted:Ada", "notify:true", "fake-click", "shadow-click", "frame-click", "confirm:true"], file: "avatar.txt", bday: "2026-01-02", country: "nl" });

  r = await ok("read");
  assert.match(await ok("click", ref(r, /link "Go to page two"/), "--read"), /Page navigated to .*page2\.html[\s\S]*h1 "Page two"/);
  assert.match(await ok("back"), /Went back/);
  assert.match(await ok("scroll", "down", "1000"), /Scrolled down\. Viewport at y=1000/);
  assert.match(await ok("shot"), /Saved .*\.jpg/);
  const before = (await ok("tabs")).split("\n").find(l => /\* zen-cli test page/.test(l));
  assert.ok(before, "selected test tab not listed");
  // A newer build restarts the helper; tab ids must stay the same.
  const now = new Date();
  utimesSync(CLI, now, now);
  assert.ok((await ok("tabs")).split("\n").includes(before), "tab id changed after a helper restart");
  assert.match(await ok("layout"), /\(active\)/);
});

test("layout editing", { skip: !RUN && "set ZEN_CLI_E2E=1 to run against a real Zen", timeout: 300_000 }, async () => {
  const line = async (id, ...args) => (await ok("tabs", "--all", ...args)).split("\n").find(l => l.startsWith(id));
  assert.match(await ok("space", "create", "Work"), /Created Space "Work"/);
  const again = await zen("space", "create", "Work");
  assert.equal(again.code, 1);
  assert.match(again.out, /already exists/);

  const opened = await ok("open", "http://127.0.0.1:8501/page2.html", "--new");
  const t = opened.match(/in (t\d+)/)[1];
  assert.match(await ok("pin", t), new RegExp(`^Pinned ${t} `));
  assert.match(await line(t), /\| pinned/);

  const created = await ok("folder", "create", "Lab", t);
  const f = created.match(/Created folder (f\d+) "Lab"/)[1];
  let layout = await ok("layout");
  assert.match(layout, new RegExp(`Lab/ \\(${f}\\)\\n\\s+Page two`));
  await ok("folder", "rename", f, "Lab2");
  assert.match(await ok("layout"), new RegExp(`Lab2/ \\(${f}\\)`));

  await ok("move", t, "--space", "Work");
  assert.match(await line(t), /\| Work \| pinned/);
  await ok("move", t, "--folder", f);
  assert.match(await line(t), /Lab2/);

  await ok("move", t, "--out");
  assert.match(await ok("essential", t), new RegExp(`Added ${t} to Essentials`));
  let r = await zen("essential", t, "--off");
  assert.equal(r.code, 1);
  assert.match(r.out, /--force/);
  assert.match(await ok("essential", t, "--off", "--force"), /now pinned in/);
  r = await zen("unpin", t);
  assert.equal(r.code, 1);
  assert.match(r.out, /--force/);
  assert.match(await ok("unpin", t, "--force"), /^Unpinned/);
  assert.ok(!/pinned/.test(await line(t)), "tab still pinned");

  const exported = JSON.parse(await ok("layout", "--json"));
  assert.equal(exported.format, "zen-cli-layout");
  assert.ok(exported.spaces.some(x => x.name === "Work"));

  const file = join(dir, "layout.json");
  writeFileSync(file, JSON.stringify({
    format: "zen-cli-layout", version: 1, exportedAt: "x", essentials: [],
    spaces: [{ name: "Imported", pinned: [{ folder: "Docs", items: [{ url: "http://127.0.0.1:8501/page.html", title: "p" }] }], open: [{ url: "http://127.0.0.1:8502/page2.html", title: "q" }] }],
  }));
  const dry = await ok("import", file, "--dry-run");
  assert.match(dry, /\+ Space "Imported"/);
  assert.match(dry, /\+ folder Imported › Docs\//);
  assert.ok(!(await ok("layout")).includes("Imported"));
  assert.match(await ok("import", file), /Imported 4 changes: 1 Spaces, 1 folders, 0 Essentials, 1 pinned tabs, 1 open tabs/);
  layout = await ok("layout");
  assert.match(layout, /Imported/);
  assert.match(layout, /Docs\//);
  assert.match(await ok("import", file), /Nothing to import: 2 already present/);

  r = await zen("folder", "ungroup", f);
  assert.equal(r.code, 1);
  assert.match(r.out, /--force/);
  await ok("pin", t);
  await ok("folder", "add", f, t);
  assert.match(await ok("folder", "ungroup", f, "--force"), new RegExp(`Ungrouped ${f} "Lab2"`));

  const tmp = (await ok("open", "http://127.0.0.1:8502/page2.html", "--new")).match(/in (t\d+)/)[1];
  const tmpFolder = (await ok("folder", "create", "Tmp", tmp)).match(/Created folder (f\d+)/)[1];
  assert.match(await ok("folder", "delete", tmpFolder, "--force"), /Deleted f\d+ "Tmp" and closed 1 tab\./);
});
