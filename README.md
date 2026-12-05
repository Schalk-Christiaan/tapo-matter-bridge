# Tapo Matter Bridge

A Home Assistant add-on that gets Tapo S200B button presses and turns straight
from the Tapo hub over Matter, on the LAN, with no cloud.

The add-on gives itself a Matter light per button, joins Home Assistant's
Matter fabric and binds each button on the hub to its light. Every command the
button sends then becomes a `tapo_button_matter` event in Home Assistant.

## Needs

- The Tapo hub (H100) added to Home Assistant's Matter (Matter Server add-on).
- The Matter Server add-on's `enable_test_net_dcl` option on: the bridge is a
  test-vendor Matter device.

## Install

1. Settings → Add-ons → Add-on store → ⋮ → Repositories: add
   `https://github.com/Schalk-Christiaan/tapo-matter-bridge`.
2. Install **Tapo Matter Bridge** and start it. Its log names each button it bound.
3. Hide the light entities it creates: they only receive the commands.

Restart the add-on after adding a button to the hub.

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

The add-on counts presses itself: presses less than **press_window_ms** (default 400) apart
make one `double_press` or `triple_press`. A single press therefore comes that long after the press.
Turn the button's own double press **off** in the Tapo app: while it is on, the hub keeps
double presses to itself and sends nothing over Matter.
