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

**Ikona Mesh Master na dnu bočnog izbornika** (ili My Server → Plugins → „Mesh Master“), tab *Pokretanje na više računala* (samo site administratori):

- odaberite zadatak (*Monitori*, *Pisači u mreži (SNMP)* ili *Prilagođena skripta* – posebno polje za Windows i za Linux/macOS) i grupu uređaja (ili *Sve grupe*) pa **Pokreni**;
- napredak po uređaju (Čeka / Izvršava se / Gotovo / Greška / Offline) osvježava se sam;
- uz *Offline računala obradi kad se spoje* posao ostaje otvoren i izvrši se na svakom offline računalu čim se njegov agent spoji (dok ga ne zaustavite);
- **CSV** – za monitore jedan red po monitoru (uređaj, grupa, OS, naziv, proizvođač, serijski broj, godina, dijagonala, priključak...), za skripte jedan red po uređaju (izlaz, greške, izlazni kod). Format je za Excel: `;` kao separator, decimalni zarez, UTF-8;
- *Ponovi neuspjele* ponovno šalje posao uređajima s greškom ili offline;
- rezultati zadnjih 30 poslova čuvaju se u `meshcentral-data/meshmaster-jobs.json` i ostaju nakon restarta servera.

![Skupno](docs/skupno.png)

## Pisači u mreži (SNMP)

Agent na odabranom računalu skenira lokalnu mrežu SNMP-om (UDP 161) i za svaki pisač dohvaća **proizvođača, model, serijski broj, ukupan broj ispisa** (i brojače po markerima), stanje tonera / potrošnog materijala, naziv, lokaciju i MAC adresu. Ne pokreće se nikakva skripta, skeniranje radi sam agent (Windows, Linux, macOS).

![Pisači](docs/pisaci.png)

- **Kartica uređaja**: sekcija *Pisači u mreži (SNMP)*, polja *Mreža* i *Community*, gumb **Skeniraj**, zatim *Preuzmi CSV*.
- **Mreža**: prazno = lokalne mreže računala (najviše /24 po sučelju); ili npr. `192.168.1.0/24`, `10.0.0.10-10.0.0.50`, `10.0.0.10-50`, više raspona odvojenih zarezom (najviše 4096 adresa).
- **Community**: zadano `public` (read-only). Podržani su SNMP v1 i v2c; vrijednosti specifične za proizvođača (HP, Kyocera, Brother, Ricoh, Xerox, Lexmark) koriste se kad standardni Printer-MIB nema serijski broj.
- **Skupno**: zadatak *Pisači u mreži (SNMP)* na stranici Mesh Master. Dovoljno je jedno računalo po mreži/lokaciji. U CSV-u se isti pisač koji je pronašlo više računala prikazuje samo jednom (po serijskom broju, MAC-u ili IP-u) s popisom računala koja su ga pronašla.
- Na pisačima mora biti uključen SNMP (v1/v2c) s istim community stringom, a firewall ne smije blokirati UDP 161 između računala i pisača.

## Serijski brojevi računala

Ikona **Mesh Master** na dnu bočnog izbornika (odvojena razmakom, u oba MeshCentral sučelja) otvara pretragu serijskih brojeva svih računala; administratori je imaju kao tab *Serijski brojevi računala*. Mogu je koristiti **svi korisnici**: svatko vidi samo računala na koja ima pravo *Device Details* (pregled kartice Details).

- Pretraga po serijskom broju (BIOS, kućište, matična ploča), asset tagu, UUID-u, nazivu računala, proizvođaču ili modelu; dovoljan je dio broja, a razmaci i crtice se zanemaruju.
- Tablica: računalo (online/offline, OS), grupa, proizvođač, model, serijski brojevi i datum podataka; klik na računalo otvara njegovu stranicu. Stupci se sortiraju klikom na naslov.
- *Samo bez serijskog broja* – računala kod kojih firmware nema serijski broj (npr. „To be filled by O.E.M.“ se prikazuje kao prazno).
- **Preuzmi CSV** – prikazani redovi, format za Excel.
- Podaci su oni koje MeshCentral već sprema o hardveru (isti kao na kartici Details), od zadnjeg spajanja agenta. Na računalima se ništa ne pokreće, pa su uključena i offline računala.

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
