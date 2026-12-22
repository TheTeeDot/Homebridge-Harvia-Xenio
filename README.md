# homebridge-harvia-xenio

Control a Harvia Xenio WiFi sauna from Apple Home, through the same cloud as the MyHarvia app.

> **Status: 0.1.0, not yet tried on a real sauna.** So far it has only been tested against a stand-in for the Harvia
> cloud. Stay near the sauna for the first starts and stops, and check the panel each time.

## Before you start the heater remotely

This plugin switches on a real heater. It is not a safety device and does not replace the door switch, the timer or
the instructions that came with your heater. Make sure that nothing is on or near the heater before any remote start.

Harvia's panels have to be made ready for remote use: with the heater off,
[hold the heater button for three seconds](https://support.harvia.com/hc/en-gb/articles/22159127041308). Where a door
switch is the safety device, this is needed again after every session and every time the door opens. The plugin cannot do
this step for you.

## Install

You need Homebridge 1.8 or later (2.x included), Node.js 22, 24 or 26, and a sauna that works in the MyHarvia app.
Fenix panels (the "MyHarvia 2" app) are not supported.

The plugin is not on npm yet. To install it from source on the Homebridge machine:

```bash
git clone https://github.com/TheTeeDot/homebridge-harvia-xenio.git
cd homebridge-harvia-xenio
npm ci
npm run build
npm pack
```

Then install the `.tgz` file that `npm pack` made, with `npm install` in your Homebridge storage folder (`hb-service add`
and the Homebridge UI only install from npm). Restart Homebridge, open the plugin's settings, and enter your MyHarvia email
and password. Running it as a child bridge is recommended.

Homebridge stores the password as plain text in its `config.json`, so use one that you use nowhere else.

## Accessories

Each feature is an accessory of its own. "Sauna" stands for the name set in the MyHarvia app.

| Accessory | HomeKit type | Default | What it does |
|---|---|---|---|
| Sauna Heater | Thermostat | always on | Heat or Off, target temperature (40 to 110 °C), current temperature |
| Sauna Temperature | Temperature sensor | on | Cabin temperature, for automations |
| Sauna Door | Contact sensor | on | Open or closed |
| Sauna Ready | Occupancy sensor | on | "Occupied" once the target (or your own "ready" temperature) is reached, until the sauna goes off |
| Sauna Session Timer | Valve | on | Session length in whole hours, and time left. It can stop the sauna but not start it |
| Sauna Light | Light | on | Cabin light |
| Sauna Fan | Fan | off | Fan on or off |
| Sauna Steamer | Humidifier | off | Steamer on or off, target humidity, current humidity |
| Sauna Humidity | Humidity sensor | off | Cabin humidity |
| Sauna Aroma | Switch | off | Aroma pump on or off |
| Sauna Dehumidifier | Switch | off | The panel's drying programme. **It can run the heater at a low temperature after a session** |
| Sauna Auto Light | Switch | off | The panel's automatic light setting |
| Sauna Auto Fan | Switch | off | The panel's automatic fan setting |
| Sauna Power | Switch | off | Heater on or off as a plain switch. Scenes and broad Siri requests can turn it on |

Switch the optional ones on in the settings if your sauna has the equipment. The schedule stored on the panel is not
exposed.

## How it behaves

**Starting.** Before every start the plugin reads the sauna's current state. It refuses to start if the door is open,
remote use is off, or the state cannot be read. Home then shows an error and the Homebridge log gives the reason. If the
panel does not confirm a start within a minute, or the start command fails, the plugin sends "off" so that the start
cannot take effect later. The steamer and the dehumidifier go through the same check.

**Stopping.** "Off" is always sent. The plugin then checks that the sauna really is off, repeats the command if it is not,
and logs an error if the sauna never confirms.

**What is shown.** If Harvia cannot be reached for about five minutes, the accessories show "No Response" instead of the last
known state. If the state says off but the sauna keeps reporting heat, it is shown as on.

**Humidity limit.** Target temperature plus target humidity is kept at 140 or below, as in the MyHarvia app. Raising the
temperature can therefore lower the target humidity.

**After a restart.** The plugin never sends a command by itself when it starts.

## Settings

| Key | Default | Meaning |
|---|---|---|
| `username`, `password` | | MyHarvia login |
| `requireDoorClosed` | `true` | Refuse a start while the door is open |
| `requireRemoteStart` | `true` | Refuse a start while remote use is off at the panel |
| `readyTemperature` | target | Fixed temperature in °C for the Ready sensor |
| `pollSeconds` | `60` | Seconds between checks (30 to 600), next to the live updates |
| `temperatureSensor`, `doorSensor`, `readySensor`, `sessionTimer`, `light` | `true` | Show the accessory |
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

## Credits and licence

[MIT](LICENSE). Built on what [ha-harvia-sauna](https://github.com/WiesiDeluxe/ha-harvia-sauna) and
[ha-harvia-xenio-wifi](https://github.com/RubenHarms/ha-harvia-xenio-wifi) found out about the API, and inspired by
[Homebridge-harvia](https://github.com/jos3phburns-afk/Homebridge-harvia). See [NOTICE.md](NOTICE.md) for details and
third-party licences.

Not affiliated with or endorsed by Harvia.
