// Tapo Matter Bridge: a Matter light per S200B button that the Tapo hub is bound to.
// A bound S200B sends Toggle on a press and Step on each turn click; each command
// becomes a tapo_button_matter event in Home Assistant. Presses in quick succession
// count as one double or triple press (the button's own double press must be off).
import { Endpoint, ServerNode, VendorId } from "@matter/main";
import { DimmableLightDevice } from "@matter/main/devices";
import { LevelControlServer, OnOffServer } from "@matter/main/behaviors";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const MATTER_WS = process.env.MATTER_WS ?? "ws://127.0.0.1:5580/ws"; // HA's Matter Server add-on
const HA_EVENT = process.env.HA_EVENT_URL ?? "http://supervisor/core/api/events/tapo_button_matter";
const STATE = `${process.env.MATTER_STORAGE_PATH ?? "."}/bridge.json`;
const OPTIONS = process.env.OPTIONS_PATH ?? "/data/options.json"; // add-on settings from HA
const DIMMER_SWITCH = 260;
const opt = existsSync(OPTIONS) ? JSON.parse(readFileSync(OPTIONS, "utf8")) : {};
const WINDOW = opt.press_window_ms ?? 400; // longest gap between presses of one double press

const send = (serial, kind, degrees) =>
  fetch(HA_EVENT, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.SUPERVISOR_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ serial: serial.toUpperCase(), kind, degrees }),
  }).then(r => r.ok || console.error("HA event failed", r.status), e => console.error("HA event failed", e.message));

// Each press waits WINDOW for a next one; the count then decides the kind
const KINDS = ["single_press", "double_press", "triple_press"];
const presses = new Map();
const press = serial => {
  const p = presses.get(serial) ?? { n: 0 };
  clearTimeout(p.timer);
  p.n++;
  p.timer = setTimeout(() => { presses.delete(serial); send(serial, KINDS[Math.min(p.n, 3) - 1]); }, WINDOW);
  presses.set(serial, p);
};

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
    // Right after a restart the Matter Server can still hold a dead session to us and time out once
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

const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
const matter = await matterServer(MATTER_WS);

// The hub's buttons: bridged endpoints of type Dimmer Switch, named by serial (= the button's MAC)
const findButtons = nodes => nodes.filter(n => n.node_id !== state.nodeId).flatMap(node => {
  const a = node.attributes;
  return Object.keys(a).filter(k => k.endsWith("/29/0")).map(k => Number(k.split("/")[0]))
    .filter(ep => a[`${ep}/29/0`].some(t => t["0"] === DIMMER_SWITCH) && a[`${ep}/57/15`])
    .map(ep => ({ hub: node.node_id, ep, serial: a[`${ep}/57/15`].toLowerCase(), name: a[`${ep}/57/5`] }));
});
const buttons = findButtons(await matter.call("get_nodes"));
if (!buttons.length) throw new Error("No Tapo buttons in Matter: add the Tapo hub to HA's Matter first");

const node = await ServerNode.create({
  id: "tapo-bridge",
  network: { port: 5541 },
  productDescription: { name: "Tapo Matter Bridge", deviceType: DimmableLightDevice.deviceType },
  basicInformation: {
    vendorName: "Tapo Matter Bridge", vendorId: VendorId(0xfff1), productId: 0x8000,
    nodeLabel: "Tapo Matter Bridge", productName: "Tapo Matter Bridge", productLabel: "Tapo Matter Bridge",
    serialNumber: "tapo-bridge", uniqueId: "tapo-bridge",
  },
});
const endpoints = new Map();
for (const b of buttons) {
  const ep = new Endpoint(DimmableLightDevice.with(PressServer, TurnServer), { id: b.serial });
  await node.add(ep);
  endpoints.set(b.serial, ep);
}
await node.start();

if (!node.lifecycle.isCommissioned || !state.nodeId) {
  const code = node.state.commissioning.pairingCodes.manualPairingCode;
  console.log("Joining HA's Matter fabric");
  state.nodeId = (await matter.call("commission_with_code", { code, network_only: true })).node_id;
  writeFileSync(STATE, JSON.stringify(state));
}

// Let the hubs send commands to us, next to HA's own admin entries
const hubs = [...new Set(buttons.map(b => b.hub))];
const read = await matter.call("read_attribute", { node_id: state.nodeId, attribute_path: "0/31/0" });
const acl = Array.isArray(read) ? read : read["0/31/0"];
const admins = acl.filter(e => e["1"] === 5).map(e => ({ privilege: 5, authMode: e["2"], subjects: e["3"], targets: e["4"] }));
await matter.call("write_attribute", {
  node_id: state.nodeId, attribute_path: "0/31/0",
  value: [...admins, { privilege: 3, authMode: 2, subjects: hubs, targets: null }],
});

for (const b of buttons) {
  const target = { node: state.nodeId, group: null, endpoint: endpoints.get(b.serial).number };
  await matter.call("set_node_binding", {
    node_id: b.hub, endpoint: b.ep,
    bindings: [{ ...target, cluster: 6 }, { ...target, cluster: 8 }],
  });
  console.log(`Bound ${b.name} (${b.serial}) to endpoint ${target.endpoint}`);
}
matter.close();
console.log("Ready");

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

