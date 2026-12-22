# Changelog

All notable changes to this plugin. Versions follow [Semantic Versioning](https://semver.org).

No version has been tried on a real sauna yet. They were tested against a stand-in for the Harvia cloud.

## 0.3.0 - 2026-12-22

The first version on npm.

### Changed

- While the panel dries the cabin after a session, the sauna now shows as off and the Dehumidifier accessory shows the
  drying. Without that accessory, the Heater reports that it is heating.

### Added

- Starting the sauna during drying, using the panel, changing the dehumidifier setting and restarting Homebridge are all
  handled.
- Heat that lasts longer than drying can, or that warms the cabin up again, is shown as on and logged as a warning.

### Good to know

- How the Harvia cloud reports drying is an assumption. See "Drying" in the README for what to check.

## 0.2.0 - 2026-12-22

Only on GitHub, not on npm.

### Changed

- The Ready sensor is now a contact sensor: **open means ready, closed means not ready**. Automations that used the
  occupancy sensor have to be set up again.
- The Dehumidifier is now a dehumidifier accessory instead of a switch.
- With the dehumidifier setting on, "off" is no longer sent to a sauna that is off already, because it might start the
  drying.

## 0.1.0 - 2026-12-22

First version. Only on GitHub, not on npm.

- Heater control from 40 to 110 °C, with sensors for temperature, door and "ready", and a session timer.
- Optional accessories for the light, fan, steamer, humidity, aroma, dehumidifier, automatic light, automatic fan and a
  plain power switch.
- A start is refused while the door is open, remote use is off, or the state of the sauna cannot be read. A start that
  fails or is not confirmed is cancelled.
- "Off" is repeated until the sauna confirms it.
- "No Response" instead of old values when Harvia cannot be reached.
