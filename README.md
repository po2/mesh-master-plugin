# Mesh Master – MeshCentral plugin

Plugin za [MeshCentral](https://github.com/Ylianst/MeshCentral) koji preko MeshAgenta pokreće skripte na udaljenim računalima i rezultate prikazuje u kartici **Plugins → Mesh Master** na stranici uređaja.

**Prva funkcionalnost: popis spojenih monitora** (naziv, proizvođač, kod proizvoda, serijski broj, godina i tjedan proizvodnje, dijagonala, priključak, rezolucija, status) te popis grafičkih adaptera.

![Monitori](docs/monitori.png)

| OS | Izvor podataka |
|---|---|
| Windows | PowerShell + WMI (`WmiMonitorID`, `WmiMonitorBasicDisplayParams`, `WmiMonitorConnectionParams`, `WmiMonitorListedSupportedSourceModes`, `Win32_VideoController`); ako WMI ne vrati ništa, koristi se `Win32_DesktopMonitor` |
| Linux / FreeBSD | `/sys/class/drm/card*-*/{status,enabled,modes,edid}`; EDID se parsira na serveru |
| macOS | `system_profiler SPDisplaysDataType -json` |

Uz to, **site administratori** imaju polje *Prilagođena skripta* za pokretanje proizvoljne PowerShell / cmd / sh / bash skripte i pregled stdout/stderr i izlaznog koda.

## Instalacija

1. U `meshcentral-data/config.json` uključite pluginove:
   ```json
   "settings": { "plugins": { "enabled": true } }
   ```
2. Ponovno pokrenite MeshCentral, zatim **My Server → Plugins → Download plugin** i upišite URL:
   `https://raw.githubusercontent.com/po2/mesh-master-plugin/claude/inspiring-pascal-yhu2ge/config.json`
   (Ako kod kasnije premjestite na drugu granu, npr. `main`, promijenite URL-ove u `config.json`.)
3. Uključite plugin i **ponovno pokrenite MeshCentral server**. Modul za agenta (`modules_meshcore/meshmaster.js`) ugrađuje se u meshcore, a agenti ga dobivaju kad se ponovno spoje na server.

Ručna instalacija (razvoj): kopirajte repozitorij u `meshcentral-data/plugins/meshmaster` i dodajte `"plugins": { "enabled": true, "list": ["meshmaster"] }` u `settings`.

## Prava

- Predefinirani zadaci (npr. *Monitori*): korisnik treba pravo **Remote Command** ili **Agent Console** na uređaju (ili puna prava).
- Prilagođene skripte: samo **site administrator**. Svako pokretanje upisuje se u dnevnik događaja uređaja.
- Server prihvaća rezultat samo od agenta kojemu je zahtjev poslan.

## Arhitektura

```
preglednik ─runTask/runCustom─▶ server (meshmaster.js: provjera prava)
server ─runScript {scripts po platformi}─▶ agent (modules_meshcore/meshmaster.js)
agent: zapiše skriptu u temp, pokrene je, vrati stdout/stderr/izlazni kod ─scriptResult─▶ server
server: parse() iz tasks/<zadatak>.js ─taskResult─▶ preglednik (tablica)
```

### Dodavanje nove funkcionalnosti

1. Napravite `tasks/<ime>.js` po uzoru na `tasks/monitors.js`: `id`, `title`, `timeout`, `scripts` (`win32` / `linux` / `darwin` → `{ shell, script }`) i `parse(platform, stdout)`.
2. Registrirajte ga u `tasks/index.js`.
3. U `meshmaster.js` dodajte gumb u `buildUi` i prikaz u `render` (sve funkcije za preglednik moraju biti navedene u `obj.exports`).

## Testovi

```bash
npm test
```

Testira EDID parser, parsere izlaza za Windows/Linux/macOS i tok poruka server ↔ agent ↔ preglednik (uključujući provjere prava).

Modul za agenta može se testirati u pravom MeshAgent runtimeu:

```bash
node test/agent-harness.js /putanja/do/meshagent
```
