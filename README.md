# Tapo Matter Bridge

A Home Assistant add-on that gets Tapo S200B button presses and turns straight
from the Tapo hub over Matter, on the LAN, with no cloud.

The add-on runs a Matter fabric of its own. It adds the Tapo hub to that fabric,
next to Home Assistant's, and binds each button on the hub to itself. Every press
and turn then becomes a `tapo_button_matter` event in Home Assistant the moment it
happens. Home Assistant's Matter never sees the add-on, so it adds no devices or
entities for it.

## Needs

- The Tapo hub (H100) added to Home Assistant's Matter (Matter Server add-on).
  The add-on finds the buttons there, and has the Matter Server open the hub for
  its own fabric once.

## Install

1. Settings → Add-ons → Add-on store → ⋮ → Repositories: add
   `https://github.com/Schalk-Christiaan/tapo-matter-bridge`.
2. Install **Tapo Matter Bridge** and start it. Its log names each button it bound.

Restart the add-on after adding a button to the hub. The hub lists the add-on as a
Matter connection named **Tapo Matter Bridge**; removing it there unbinds the buttons.

## Page

**Open Web UI** on the add-on (or **Tapo buttons** in the sidebar) shows each button with
its serial and whether it is bound, and every event live as it comes in. Press a button to
see which serial it is, then **Copy trigger** for a ready automation trigger. When the
add-on cannot start, the page says why.

## Event

`tapo_button_matter`:

| Field | Value |
|---|---|
| `serial` | the button's serial (its MAC), e.g. `EC750C8999FB` |
| `kind` | `single_press`, `double_press`, `triple_press`, `rotate_right` or `rotate_left` |
| `degrees` | turns only: degrees for this click, negative to the left |

```yaml
triggers:
  - trigger: event
    event_type: tapo_button_matter
    event_data: { serial: EC750C8999FB, kind: single_press }
actions:
  - action: light.toggle
    target: { entity_id: light.l530_2 }
```

## Double presses

Every press comes the moment it is made, so a single press acts without delay. A next
press less than **press_window_ms** (default 400) later comes as a `double_press`, and one
more as a `triple_press`. A double press therefore comes after a `single_press`: an
automation that does something else on a double press first undoes what the single press
did, e.g. toggles the light back.

Turn the button's own double press **off** in the Tapo app: while it is on, the hub keeps
double presses to itself and sends nothing over Matter.

## From 2.x

2.x joined Home Assistant's Matter fabric as a bridge, with a device per button. 3.0 takes
that device out of Home Assistant on its first start, with its entities, and clears the
hub's bindings to it. A `single_press` now also comes before each `double_press`: check
automations that use both.
