// Tapo Matter Bridge: Tapo S200B presses and turns, straight from the Tapo hub over Matter.
// The add-on runs a Matter fabric of its own. It adds the Tapo hub to that fabric, through a
// commissioning window that HA's Matter Server opens on the hub, and binds each S200B on the hub
// to an endpoint here. A bound S200B sends Toggle on a press and Step on each turn click; each
// becomes a tapo_button_matter event in HA the moment it arrives. HA's Matter never sees this
// node, so it makes no device or entity for it.
import { ControllerBehavior, Endpoint, Seconds, ServerNode, VendorId } from "@matter/main";
import { AccessControlServer, LevelControlServer, OnOffServer } from "@matter/main/behaviors";
import { DimmableLightDevice } from "@matter/main/devices";
import { FabricManager } from "@matter/main/protocol";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

const MATTER_WS = process.env.MATTER_WS ?? "ws://127.0.0.1:5580/ws"; // HA's Matter Server add-on
const HA_EVENT = process.env.HA_EVENT_URL ?? "http://supervisor/core/api/events/tapo_button_matter";
const HA_TOKEN = process.env.SUPERVISOR_TOKEN ?? process.env.HA_TOKEN;
const STORAGE = process.env.MATTER_STORAGE_PATH ?? ".";
const OPTIONS = process.env.OPTIONS_PATH ?? "/data/options.json"; // add-on settings from HA
const DIMMER_SWITCH = 260;
const opt = existsSync(OPTIONS) ? JSON.parse(readFileSync(OPTIONS, "utf8")) : {};
const WINDOW = opt.press_window_ms ?? 400; // longest gap between the presses of one double press

// The add-on's page in HA (ingress): what the bridge is doing, and every event it sends, live
const UI_PORT = Number(process.env.UI_PORT ?? 8541);
const UI_FROM = process.env.UI_FROM ?? "172.30.32.2"; // HA's ingress proxy; nobody else may open the page
const status = { phase: "starting", error: null, window: WINDOW, buttons: [], events: [] };
const clients = new Set();
const update = () => { for (const c of clients) c.write(`data: ${JSON.stringify(status)}\n\n`); };
setInterval(() => { for (const c of clients) c.write(":\n\n"); }, 25_000); // keeps the proxy from closing the stream
const page = readFileSync(new URL("ui.html", import.meta.url));
createServer((req, res) => {
  if (req.socket.remoteAddress?.replace(/^::ffff:/, "") !== UI_FROM) return res.writeHead(403).end();
  if (req.url.split("?")[0] !== "/events") return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page);
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  clients.add(res);
  req.on("close", () => clients.delete(res));
  update();
}).listen(UI_PORT);

const send = (serial, kind, degrees) => {
  const event = { serial: serial.toUpperCase(), kind, degrees };
  fetch(HA_EVENT, {
    method: "POST",
    headers: { Authorization: `Bearer ${HA_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(event),
  }).then(r => r.ok || console.error("HA event failed", r.status), e => console.error("HA event failed", e.message));
  status.events = [{ ...event, at: Date.now() }, ...status.events].slice(0, 20);
  update();
};

// Every press goes out the moment it comes, so a single press acts at once. A next press less
// than WINDOW later counts on: the second is a double_press, the third a triple_press. A double
// press thus comes after a single_press, and an automation for it undoes what that one did.
const KINDS = ["single_press", "double_press", "triple_press"];
const presses = new Map();
const press = serial => {
  const p = presses.get(serial) ?? { n: 0 };
  clearTimeout(p.timer);
  p.n = p.n % KINDS.length + 1;
  send(serial, KINDS[p.n - 1]);
  p.timer = setTimeout(() => presses.delete(serial), WINDOW);
  presses.set(serial, p);
};

// The endpoint a button is bound to: its id is the button's serial
class PressServer extends OnOffServer {
  toggle() {
    press(this.endpoint.id);
    return super.toggle();
  }
}

class TurnServer extends LevelControlServer {
  step(request) {
    const up = request.stepMode === 0;
    send(this.endpoint.id, up ? "rotate_right" : "rotate_left", up ? request.stepSize : -request.stepSize);
    return super.step(request);
  }
}

async function matterServer(url) {
  const ws = new WebSocket(url);
  await new Promise((ok, fail) => { ws.onmessage = ok; ws.onerror = () => fail(new Error(`no Matter Server at ${url}`)); });
  const pending = new Map();
  let n = 0;
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data), p = pending.get(m.message_id);
    if (!p) return;
    pending.delete(m.message_id);
    "error_code" in m ? p.fail(new Error(`${p.command}: ${m.error_code} ${m.details ?? ""}`)) : p.ok(m.result);
  };
  const once = (command, args) => new Promise((ok, fail) => {
    const id = String(++n);
    pending.set(id, { ok, fail, command });
    ws.send(JSON.stringify({ message_id: id, command, args }));
  });
  return {
    // Right after a restart the Matter Server can still hold a dead session to a node and time out once
    call: async (command, args = {}) => {
      for (let i = 1; ; i++) {
        try { return await once(command, args); } catch (e) {
          if (i === 3) throw e;
          console.error(e.message, "- retrying");
          await sleep(5000);
        }
      }
    },
    close: () => ws.close(),
  };
}

// 2.x joined HA's own fabric as a Matter bridge, and kept its node id there in bridge.json
const OLD_STATE = `${STORAGE}/bridge.json`;
const oldNode = existsSync(OLD_STATE) ? JSON.parse(readFileSync(OLD_STATE, "utf8")).nodeId : undefined;

// The hub's buttons: bridged endpoints of type Dimmer Switch, named by serial (= the button's MAC)
const findButtons = nodes => nodes.filter(n => n.node_id !== oldNode).flatMap(node => {
  const a = node.attributes;
  return Object.keys(a).filter(k => k.endsWith("/29/0")).map(k => Number(k.split("/")[0]))
    .filter(ep => a[`${ep}/29/0`].some(t => t["0"] === DIMMER_SWITCH) && a[`${ep}/57/15`])
    .map(ep => ({ hub: node.node_id, ep, serial: a[`${ep}/57/15`].toLowerCase(), name: a[`${ep}/57/5`] }));
});

let buttons = [];
async function start(matter) {
  buttons = findButtons(await matter.call("get_nodes"));
  status.buttons = buttons.map(b => ({ name: b.name || "Tapo button", serial: b.serial.toUpperCase(), bound: null }));
  update();
  if (!buttons.length) throw new Error("No Tapo buttons in Matter: add the Tapo hub to HA's Matter first");

  // Nothing commissions this node: it is the controller of its own fabric
  const node = await ServerNode.create(ServerNode.RootEndpoint.with(ControllerBehavior), {
    id: "tapo-buttons",
    network: { port: 5541 },
    commissioning: { enabled: false },
    basicInformation: {
      vendorName: "Tapo Matter Bridge", vendorId: VendorId(0xfff1), productId: 0x8001,
      nodeLabel: "Tapo Matter Bridge", productName: "Tapo Matter Bridge",
      serialNumber: "tapo-buttons", uniqueId: "tapo-matter-bridge-3",
    },
    controller: { adminFabricLabel: "Tapo Matter Bridge", ble: false },
  });
  const receivers = new Map();
  for (const b of buttons) {
    const endpoint = new Endpoint(DimmableLightDevice.with(PressServer, TurnServer), { id: b.serial });
    await node.add(endpoint);
    receivers.set(b.serial, endpoint);
  }
  await node.start();

  // Each hub joins this fabric once; matter.js keeps it as a peer from then on
  const hubs = new Map();
  for (const id of new Set(buttons.map(b => b.hub))) {
    let hub = node.peers.get(`hub-${id}`);
    if (!hub) {
      console.log(`Adding the Tapo hub (Matter node ${id}) to the bridge's own fabric`);
      const window = await matter.call("open_commissioning_window", { node_id: id });
      hub = await node.peers.commission({ id: `hub-${id}`, pairingCode: window.setup_manual_code, timeout: Seconds(120) });
    }
    hubs.set(id, hub);
  }

  // The hubs may send commands to this node, on this fabric only
  const addresses = [...hubs.values()].map(h => h.stateOf("commissioning").peerAddress);
  const { fabricIndex } = addresses[0];
  const acl = node.stateOf(AccessControlServer).acl.filter(e => !(e.fabricIndex === fabricIndex && e.privilege === 3));
  await node.setStateOf(AccessControlServer, {
    acl: [...acl, { fabricIndex, privilege: 3, authMode: 2, subjects: addresses.map(a => a.nodeId), targets: null }],
  });

  // One button that will not bind should not keep the others from working. A binding is fabric
  // scoped: this writes only this fabric's entries on the hub, and leaves HA's alone.
  const me = node.env.get(FabricManager).for(fabricIndex).nodeId;
  for (const [i, b] of buttons.entries()) {
    const target = { node: me, endpoint: receivers.get(b.serial).number, fabricIndex };
    try {
      await hubs.get(b.hub).endpoints.require(b.ep).setStateOf("binding", {
        binding: [{ ...target, cluster: 6 }, { ...target, cluster: 8 }],
      });
      status.buttons[i].bound = true;
      console.log(`Bound ${b.name} (${b.serial}) to endpoint ${target.endpoint}`);
    } catch (e) {
      Object.assign(status.buttons[i], { bound: false, error: e.message });
      console.error(`Could not bind ${b.name} (${b.serial}):`, e.message);
    }
    update();
  }

  // From 2.x: take the old bridge out of HA's Matter, with its device and entities, and clear the
  // hub's bindings to it on HA's fabric, so the hub stops sending to a node that is gone
  if (oldNode !== undefined) {
    console.log(`Removing the old bridge (Matter node ${oldNode}) from HA`);
    try {
      for (const b of buttons) await matter.call("set_node_binding", { node_id: b.hub, endpoint: b.ep, bindings: [] });
      await matter.call("remove_node", { node_id: oldNode });
      rmSync(`${STORAGE}/tapo-bridge`, { recursive: true, force: true });
      rmSync(OLD_STATE, { force: true });
    } catch (e) { console.error("Could not remove the old bridge:", e.message); }
  }
}

// A failed start stays up with its error on the page (and in the log), instead of exiting
try {
  const matter = await matterServer(MATTER_WS);
  try { await start(matter); } finally { matter.close(); }
  status.phase = "ready";
  console.log("Ready");
} catch (e) {
  Object.assign(status, { phase: "failed", error: e.message });
  console.error(e.message);
}
update();

// A button added to (or taken off) the hub: restart, which gives it its endpoint and binding
const serials = buttons.map(b => b.serial).sort().join();
setInterval(async () => {
  try {
    const m = await matterServer(MATTER_WS);
    const now = findButtons(await m.call("get_nodes"));
    m.close();
    if (!now.length || now.map(b => b.serial).sort().join() === serials) return;
    console.log("The hub's buttons changed: restarting");
    await fetch("http://supervisor/addons/self/restart", {
      method: "POST", headers: { Authorization: `Bearer ${process.env.SUPERVISOR_TOKEN}` },
    });
  } catch (e) { console.error("Button check:", e.message); }
}, 60_000);
