# Changelog

All notable changes to this plugin. Versions follow [Semantic Versioning](https://semver.org).

No version has been tried on a real sauna yet. They were tested against a stand-in for the Harvia cloud.

## 0.4.2 - 2026-12-26

### Fixed

These three only matter when Harvia wrongly says that the sauna is off while it is heating:

- Home went back to "off" when the measurements stopped for ten minutes. It now stays on until they say that the heat is off.
- Home went back to "off" when the heater paused at its target temperature. The heat now has to be off for five minutes.
- Such a pause also counted as the confirmation of an "off", which was then not sent again.

### Security

- Answers from Harvia are limited to 1 MB, as live messages already were.
- Error texts from Harvia can no longer add lines or terminal codes to the Homebridge log.

## 0.4.1 - 2026-12-22

### Fixed

- Pressing Off during a start, or just after a failed one, could end the follow-up too early: a start that reached the
  panel late could then leave the heater on.
- If Harvia wrongly says the sauna is off while it is heating, Off was sent only once and Home showed off for a minute or
  two. Off is now repeated until the measurements say that the heater is off, and Home shows on until then.
- Ready could open at the start of a session, because of the status from the session before.
- Remote Start could open while a failed start was still being cancelled.
- If Harvia keeps refusing the login token, the plugin no longer logs in again on every request, only once in five minutes.
- A live connection that Harvia accepts and then ends at once is retried less and less often, not every second or two.

### Changed

- A burst of setting changes is followed by one check instead of one for each change.
- The login address is checked before the login is sent there.

## 0.4.0 - 2026-12-22

### Added

- Remote Start, a contact sensor that is open while remote use is switched on at the panel and the sauna can be started from
  the app. It is closed while the door is open or the sauna is on, and shows "No Response" when the status is unknown. It is
  on by default and has its own setting, `remoteStartSensor`. The README has steps to check it on your panel.

## 0.3.2 - 2026-12-22

The plugin works exactly as in 0.3.1. Only the way new versions are published and the README's section about it changed.

### Changed

- New versions are now published to npm automatically from GitHub, together with their release notes.

## 0.3.1 - 2026-12-22

### Fixed

- Pressing Heat while an "off" was not confirmed yet could stop the plugin from following up that "off", so the heater
  could stay on without a warning. A refused start now leaves the "off" in place.
- Pressing Heat again before "off" was confirmed could leave Home showing off, without sending a start. It now sends one,
  after the usual check.
- A start is refused when Harvia's current answer lacks the door and remote-use status, instead of using the last known one.
- An answer from Harvia without an on/off value no longer allows a start or confirms an "off".
- When two reads overlap, an older answer no longer hides a newer one.
- One measurement dated in the future no longer blocks the ones after it.

### Changed

- Live messages from Harvia are limited to 1 MB.

### Good to know

- Works with Homebridge 2.6, which needs Node.js 22.20 or later, 24 or 26.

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
