# homebridge-harvia-xenio

Control a Harvia Xenio WiFi sauna from Apple Home, through the same cloud as the MyHarvia app.

> **Status: 0.4.1, not yet tried on a real sauna.** So far it has only been tested against a stand-in for the Harvia
> cloud. Stay near the sauna for the first starts and stops, and check the panel each time.

## Before you start the heater remotely

This plugin switches on a real heater. It is not a safety device and does not replace the door switch, the timer or
the instructions that came with your heater. Make sure that nothing is on or near the heater before any remote start.

Harvia's panels have to be made ready for remote use: with the heater off,
[hold the heater button for three seconds](https://support.harvia.com/hc/en-gb/articles/22159127041308). Where a door
switch is the safety device, this is needed again after every session and every time the door opens. The plugin cannot do
this step for you.

Everyone you share your Apple Home with can start the sauna once remote use is on, and so may anyone who can talk to your
HomePod, because Siri treats the heater as an ordinary thermostat. Switch on remote use at the panel only when you plan to
use it.

## Install

You need Homebridge 1.8 or later (2.x included), Node.js 22.12 or later, 24 or 26 (Homebridge 2.6 needs at least 22.20), and a sauna that works in the MyHarvia app.
Fenix panels (the "MyHarvia 2" app) are not supported.

In the Homebridge UI, open **Plugins**, search for `homebridge-harvia-xenio` and install it. Or, in a terminal on a machine
that runs Homebridge as a service:

```bash
sudo hb-service add homebridge-harvia-xenio
```

Then open the plugin's settings, enter your MyHarvia email and password, and restart Homebridge. Running it as a child
bridge is recommended.

Homebridge stores the password as plain text in its `config.json`, so use one that you use nowhere else.

## Accessories

Each feature is an accessory of its own. "Sauna" stands for the name set in the MyHarvia app.

| Accessory | HomeKit type | Default | What it does |
|---|---|---|---|
| Sauna Heater | Thermostat | always on | Heat or Off, target temperature (40 to 110 °C), current temperature |
| Sauna Temperature | Temperature sensor | on | Cabin temperature, for automations |
| Sauna Door | Contact sensor | on | Open or closed |
| Sauna Ready | Contact sensor | on | **Open = ready, closed = not ready.** Opens once the target (or your own "ready" temperature) is reached, and closes when the sauna goes off |
| Sauna Remote Start | Contact sensor | on | **Open = you can start the sauna from the app, closed = you cannot.** See [Remote start sensor](#remote-start-sensor) |
| Sauna Session Timer | Valve | on | Session length in whole hours, and time left. It can stop the sauna but not start it |
| Sauna Light | Light | on | Cabin light |
| Sauna Fan | Fan | off | Fan on or off |
| Sauna Steamer | Humidifier | off | Steamer on or off, target humidity, current humidity |
| Sauna Humidity | Humidity sensor | off | Cabin humidity |
| Sauna Aroma | Switch | off | Aroma pump on or off |
| Sauna Dehumidifier | Dehumidifier | off | Turns the panel's drying setting on or off, and shows when the sauna is drying. **This runs the heater after a session**, see [Drying](#drying) |
| Sauna Auto Light | Switch | off | The panel's automatic light setting |
| Sauna Auto Fan | Switch | off | The panel's automatic fan setting |
| Sauna Power | Switch | off | Heater on or off as a plain switch. Scenes and broad Siri requests can turn it on |

Every accessory except the heater has its own on/off setting, under **Accessories** in the plugin settings or in
`config.json`. Restart Homebridge after a change; an accessory that is switched off is removed from Home. The schedule stored on the panel is not
exposed.

## How it behaves

**Starting.** Before every start the plugin reads the sauna's current state. It refuses to start if the door is open,
remote use is off, or the state cannot be read or is incomplete. Home then shows an error and the Homebridge log gives the reason. If the
panel does not confirm a start within a minute, or the start command fails, the plugin sends "off" so that the start
cannot take effect later. The steamer and the dehumidifier go through the same check.

**Stopping.** "Off" is sent (with one exception, see [Drying](#drying)). The plugin then checks that the sauna really is off, repeats the command if it is not,
and logs an error if the sauna never confirms. If you ask for a start meanwhile and it is refused, the "off" is still
followed up.

**What is shown.** If Harvia cannot be reached for about five minutes, the accessories show "No Response" instead of the last
known state. If the state says off but the sauna keeps reporting heat, it is shown as on until it has reported no heat for
five minutes.

**Humidity limit.** Target temperature plus target humidity is kept at 140 or below, as in the MyHarvia app. Raising the
temperature can therefore lower the target humidity.

**After a restart.** The plugin never sends a command by itself when it starts.

### Remote start sensor

This sensor opens once remote use is switched on at the panel (the three-second hold). It uses the same status as the check
before a start, so it follows these rules:

| Situation | Sensor |
|---|---|
| The sauna is off, remote use is on and the door is closed | Open |
| Remote use is off | Closed |
| The door is open | Closed, because a start would be refused. With `requireDoorClosed` off, the door is ignored |
| The sauna is on, or an "off" is not confirmed yet | Closed, because there is nothing to start |
| The sauna is drying | Whatever the panel reports: open only if it still allows a remote start |
| The status is missing or too old | No Response, never open |

An open sensor is not a safety check. Look at the heater before you start it.

**Check it on your panel.** Which status means "remote use is on" was worked out by users of other panels. To test yours,
without starting the heater:

1. With the sauna off, open the door and close it again. The sensor should be closed.
2. Hold the heater button for three seconds. The sensor should open, within about a minute at most.
3. Open the door. The sensor should close.
4. Close the door. On a panel with a door switch the sensor should stay closed until you hold the button again.

If a step goes differently, the panel uses the status in another way. Please open an issue and say which step it was.

### Drying

With the dehumidifier setting on, the panel dries the cabin after every session, whether you switch the sauna off or its
time runs out. According to
[Harvia's manual](https://cdn.shopify.com/s/files/1/0542/4037/9061/files/Harvia-CX004WIFI-IOM.pdf) for the CX004WIFI, the
heater is then on at 40 °C for 45 minutes, together with the fan if one is connected. This **cannot be stopped remotely**,
only with the button on the panel.

While the sauna dries, the sauna shows as off and the Dehumidifier accessory shows that it is dehumidifying. If you leave
that accessory out, the Heater accessory stays on Off but reports that it is heating, so that a running heater is never
hidden.

| What happens while drying | What the plugin does |
|---|---|
| You start the sauna in Home | Sends the start after the usual check, and shows a session once it is accepted. The manual says that this works with a safety switch. With a door switch (such as a reed sensor on the door), the start is refused: first stop the drying at the panel and switch remote use on again. The drying keeps showing, and the log gives these steps |
| Someone starts it at the panel or in the MyHarvia app | Shows a session |
| Someone stops the drying at the panel | Shows no drying and no session |
| You press Off in Home | Nothing is sent, because it could not stop the drying. The log says so |
| You change the dehumidifier setting | Applies to the next session; this drying still shows |
| Homebridge restarts | Recognises the drying again within a few minutes |
| The heat lasts more than 55 minutes, or the cabin warms up again above 50 °C | Stops calling it drying, shows the sauna as on and logs a warning |

Because an "off" might start the drying, it is not sent to a sauna that is off already.

**How the Harvia cloud reports drying is not known.** The plugin assumes that the state says "off" while the measurements
keep reporting heat. It takes a minute or two to be sure. If the cloud keeps saying "on" instead, drying cannot be told
apart from a failed "off", so the sauna stays shown as on and the log says to check the panel. Those log messages contain
the values needed to improve this.

Turning off the accessory in the plugin settings only hides it. It does not change the setting on the panel.

## Settings

| Key | Default | Meaning |
|---|---|---|
| `username`, `password` | | MyHarvia login |
| `requireDoorClosed` | `true` | Refuse a start while the door is open |
| `requireRemoteStart` | `true` | Refuse a start while remote use is off at the panel |
| `readyTemperature` | target | Fixed temperature in °C for the Ready sensor |
| `pollSeconds` | `60` | Seconds between checks (30 to 600), next to the live updates |
| `temperatureSensor`, `doorSensor`, `readySensor`, `remoteStartSensor`, `sessionTimer`, `light` | `true` | Show the accessory |
| `fan`, `steamer`, `humiditySensor`, `aroma`, `dehumidifier`, `autoLight`, `autoFan`, `powerSwitch` | `false` | Show the accessory |

## Known limits

- The API is unofficial, and Harvia can change it at any time.
- The remote-use status is less well understood than the door status. If starts work in the MyHarvia app but this plugin
  says that remote use is off, switch off `requireRemoteStart` and please open an issue with the log message.
- If the panel itself loses its internet connection, Harvia keeps repeating the last state it knew, and the plugin cannot
  tell the difference.
- How the Home app displays a session timer of several hours has not been checked.

## Development

`npm test` builds the plugin and runs it inside the real Homebridge API against a local stand-in for the Harvia cloud.
No Harvia account is used.

### Releasing

Raise the version with `npm version <version> --no-git-tag-version` and add its notes to [CHANGELOG.md](CHANGELOG.md).
**Merging that to `main` publishes it:** the [publish workflow](.github/workflows/publish.yml) runs the tests, publishes to
npm, and creates the tag and the GitHub release with the same notes. Changes that keep the version publish nothing.

## Credits and licence

[MIT](LICENSE). Built on what [ha-harvia-sauna](https://github.com/WiesiDeluxe/ha-harvia-sauna) and
[ha-harvia-xenio-wifi](https://github.com/RubenHarms/ha-harvia-xenio-wifi) found out about the API, and inspired by
[Homebridge-harvia](https://github.com/jos3phburns-afk/Homebridge-harvia). See [NOTICE.md](NOTICE.md) for details and
third-party licences.

Not affiliated with or endorsed by Harvia.
