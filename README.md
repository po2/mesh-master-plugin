# Mesh Master – MeshCentral plugin

Plugin za [MeshCentral](https://github.com/Ylianst/MeshCentral) koji preko MeshAgenta pokreće skripte na udaljenim računalima i rezultate prikazuje u kartici **Plugins → Mesh Master** na stranici uređaja.

**Prva funkcionalnost: popis spojenih monitora** (naziv, proizvođač, kod proizvoda, serijski broj, godina i tjedan proizvodnje, dijagonala, priključak, rezolucija, status) te popis grafičkih adaptera.

![Monitori](docs/monitori.png)

| OS | Izvor podataka |
|---|---|
| Windows | PowerShell + WMI (`WmiMonitorID`, `WmiMonitorBasicDisplayParams`, `WmiMonitorConnectionParams`, `WmiMonitorListedSupportedSourceModes`, `Win32_VideoController`); ako WMI ne vrati ništa, koristi se `Win32_DesktopMonitor` |
| Linux / FreeBSD | `/sys/class/drm/card*-*/{status,enabled,modes,edid}`; EDID se parsira na serveru |
| macOS | `system_profiler SPDisplaysDataType -json` |

## Skupno pokretanje i CSV

**My Server → Plugins → klik na „Mesh Master“** (samo site administratori):

- odaberite zadatak (*Monitori* ili *Prilagođena skripta* – posebno polje za Windows i za Linux/macOS) i grupu uređaja (ili *Sve grupe*) pa **Pokreni**;
- napredak po uređaju (Čeka / Izvršava se / Gotovo / Greška / Offline) osvježava se sam;
- uz *Offline računala obradi kad se spoje* posao ostaje otvoren i izvrši se na svakom offline računalu čim se njegov agent spoji (dok ga ne zaustavite);
- **CSV** – za monitore jedan red po monitoru (uređaj, grupa, OS, naziv, proizvođač, serijski broj, godina, dijagonala, priključak...), za skripte jedan red po uređaju (izlaz, greške, izlazni kod). Format je za Excel: `;` kao separator, decimalni zarez, UTF-8;
- *Ponovi neuspjele* ponovno šalje posao uređajima s greškom ili offline;
- rezultati zadnjih 30 poslova čuvaju se u `meshcentral-data/meshmaster-jobs.json` i ostaju nakon restarta servera.

![Skupno](docs/skupno.png)

## Pojedinačni uređaj

Uz to, **site administratori** imaju polje *Prilagođena skripta* za pokretanje proizvoljne PowerShell / cmd / sh / bash skripte i pregled stdout/stderr i izlaznog koda.

## Instalacija

1. U `meshcentral-data/config.json` uključite pluginove:
   ```json
   "settings": { "plugins": { "enabled": true } }
   ```
2. Ponovno pokrenite MeshCentral, zatim **My Server → Plugins → Download plugin** i upišite URL:
   `https://raw.githubusercontent.com/po2/mesh-master-plugin/main/config.json`
   (URL-ovi u `config.json` pokazuju na granu `main`.)
3. Uključite plugin i **ponovno pokrenite MeshCentral server**. Modul za agenta (`modules_meshcore/meshmaster.js`) ugrađuje se u meshcore, a agenti ga dobivaju kad se ponovno spoje na server.

Ako Install / Upgrade u sučelju „ne radi ništa“: MeshCentral greške instalacije ispisuje samo u svoju konzolu/log. Pokrenite na serveru (kao korisnik pod kojim radi MeshCentral):

```bash
curl -sLO https://raw.githubusercontent.com/po2/mesh-master-plugin/main/tools/diagnose-install.js
node diagnose-install.js /putanja/do/meshcentral-data
```

Skripta provjerava postavke, proxy, pristup GitHubu, preuzimanje ZIP-a i prava pisanja te kaže koji korak ne prolazi.

Ručna instalacija (razvoj): kopirajte repozitorij u `meshcentral-data/plugins/meshmaster` i dodajte `"plugins": { "enabled": true, "list": ["meshmaster"] }` u `settings`.

## Prava

- Predefinirani zadaci (npr. *Monitori*): korisnik treba pravo **Remote Command** ili **Agent Console** na uređaju (ili puna prava).
- Prilagođene skripte i skupno pokretanje: samo **site administrator**. Skupni posao uključuje samo uređaje na kojima autor ima pravo pokretanja naredbi. Svako pokretanje prilagođene skripte upisuje se u dnevnik događaja uređaja.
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
