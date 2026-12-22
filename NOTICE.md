# Credits and third-party notices

This plugin talks to an undocumented API. It exists because others worked out how that API behaves.

## ha-harvia-sauna

https://github.com/WiesiDeluxe/ha-harvia-sauna, MIT License.

Source of the status-code meanings, the start check, the whole-hour session length, the temperature and humidity
limit, the Fahrenheit rounding rule, the live-feed renewal interval and the check for heat while the state says off.
This plugin reimplements them in TypeScript, and its tests reuse status readings that the project published. Its
licence follows.

> MIT License
>
> Copyright (c) 2024-2026 Harvia Sauna HA Integration Contributors
>
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

## ha-harvia-xenio-wifi

https://github.com/RubenHarms/ha-harvia-xenio-wifi by Ruben Harms.

The original work on the MyHarvia API for Xenio. That repository has no licence, so none of its code was copied. It
was used to check how the API behaves.

## Homebridge-harvia

https://github.com/jos3phburns-afk/Homebridge-harvia by jos3phburns-afk, declared MIT in its `package.json`.

The first Homebridge plugin for the Xenio, and the starting point for this one's feature list. This plugin was written
from scratch and does not contain its code.

## Installed dependencies

These are installed separately by npm, under their own licences: `amazon-cognito-identity-js` (Apache-2.0) and `ws`
(MIT).

Harvia, Xenio and MyHarvia are names of Harvia. This project is not affiliated with or endorsed by Harvia.
