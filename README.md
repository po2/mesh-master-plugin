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

**Ikona Mesh Master na dnu bočnog izbornika** (ili My Server → Plugins → „Mesh Master“), tab *Pokretanje na više računala* (samo site administratori). Stranica izgleda kao MeshCentralove stranice i prati odabranu temu, svijetli/tamni način i vlastiti CSS, u novom i u klasičnom sučelju. Ima podkartice **Poslovi** (popis poslova; *Prikaži* otvara rezultate posla umjesto popisa), **Novo pokretanje** i **Spremljene skripte**:

- odaberite zadatak (*Monitori*, *Pisači u mreži (SNMP)*, *Prilagođena skripta* – posebno polje za Windows i za Linux/macOS – ili *Spremljena skripta*) i označite računala pa **Pokreni**;
- **računala** se biraju kao na tabu Speedtest: grupa, pretraga po imenu (velika i mala slova i č, ć, š, ž, đ nisu bitni), kvačice s oznakom online/offline te *označi sve* / *ništa* (samo prikazana). Za spremljenu skriptu prikazuju se samo računala s OS-om za koji je skripta;
- napredak po uređaju (Čeka / Izvršava se / Gotovo / Greška / Offline) osvježava se sam;
- uz *Offline računala obradi kad se spoje* posao ostaje otvoren i izvrši se na svakom offline računalu čim se njegov agent spoji (dok ga ne zaustavite);
- **CSV** – za monitore jedan red po monitoru (uređaj, grupa, OS, naziv, proizvođač, serijski broj, godina, dijagonala, priključak...), za skripte jedan red po uređaju (izlaz, greške, izlazni kod). Format je za Excel: `;` kao separator, decimalni zarez, UTF-8;
- *Ponovi neuspjele* ponovno šalje posao uređajima s greškom ili offline;
- rezultati zadnjih 30 poslova čuvaju se u `meshcentral-data/meshmaster-jobs.json` i ostaju nakon restarta servera.

**Spremljene skripte** (ista stranica, samo site administratori):
- **Učitavanje:** datoteka `.ps1` (PowerShell), `.bat` / `.cmd` (cmd) ili `.sh` (sh; bash ako prvi red sadrži `bash`), najviše 1 MB. Naziv se popuni iz imena datoteke i može se promijeniti; opis je neobavezan. Skripta upisana u polje *Prilagođena skripta* može se spremiti linkom *spremi kao skriptu na server*.
- **Isti naziv:** skripta s istim nazivom (bez obzira na velika i mala slova) zamjenjuje staru uz potvrdu. Nova verzija bez opisa zadržava stari opis.
- **Popis:** naziv, opis, OS i shell, veličina, tko i kada ju je spremio. Akcije: *Pokreni…* (odabere je u obrascu gore), *Pregledaj*, *Preuzmi*, *Uredi* (naziv i opis), *Obriši*.
- **Kopija u poslu:** posao pamti skriptu kakva je bila pri pokretanju, pa kasnija izmjena ili brisanje ne mijenja posao koji još čeka offline računala.
- Skripte su u `meshcentral-data/meshmaster-scripts/` (`index.json` i jedna `.txt` datoteka po skripti). Svako pokretanje upisuje se u događaje uređaja.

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
- Izgled prati MeshCentral: odabranu temu, svijetli/tamni način i vlastiti CSS, u novom i u klasičnom sučelju. Alatna traka ostaje na mjestu, a pomiče se samo tablica, koja koristi cijelu visinu prozora.
- Tablica: računalo (s ikonom kao u popisu uređaja, siva kad je offline), OS, grupa, proizvođač, model, serijski brojevi i datum podataka. Svako računalo je u jednom redu, a klik na računalo otvara njegovu stranicu. Stupci se sortiraju klikom na naslov.
- **Stupci** (ikona desno na alatnoj traci): izbor stupaca koji se prikazuju, pamti se u pregledniku. *Asset tag* i *UUID* zadano su skriveni; *Zadani stupci* vraća zadani izbor.
- *Samo bez serijskog broja* – računala kod kojih firmware nema serijski broj (npr. „To be filled by O.E.M.“ se prikazuje kao prazno).
- **Preuzmi CSV** – prikazani redovi, format za Excel.
- Podaci su oni koje MeshCentral već sprema o hardveru (isti kao na kartici Details), od zadnjeg spajanja agenta. Na računalima se ništa ne pokreće, pa su uključena i offline računala. Server ih iz baze čita najviše jednom u 10 sekundi, a prava korisnika provjerava kod svakog zahtjeva.
- Ista pretraga postoji i kao zaseban plugin [Mesh Master - Serial Numbers](https://github.com/po2/MeshMaster-SerialNumbers).

## Speedtest (Windows)

Tab **Speedtest** na stranici Mesh Master (samo site administratori; izgleda kao MeshCentralove stranice i prati odabranu temu, svijetli/tamni način i vlastiti CSS). Ima podkartice **Računala** (popis s rezultatima; *Graf* otvara graf računala umjesto popisa), **Novi speedtest** i **Postavke** (adresa servera, Ookla speedtest.exe, iperf3): mjerenje brzine veze na odabranim Windows računalima svakih X minuta (5 – 60, u koracima od 5) kroz Y dana (najviše 30) i neprekidni ping. Testove izvršava samo računalo iz Task Schedulera (zadatak `MeshMaster Speedtest`, kao SYSTEM), pa mjerenja rade i kad MeshCentral server ili agent nisu dostupni. Rezultati se spremaju na računalu i po potrebi preuzimaju na server.

![Speedtest](docs/speedtest.png)

| Test | Što mjeri |
|---|---|
| **Ookla speedtest.net** | download, upload, ping, jitter, gubitak paketa, server, ISP i link na rezultat; zadano najbliži server, ili upišite ID servera |
| **Mesh server** | ping, download i upload prema MeshCentral serveru (1, 5, 10 ili 25 MB) |
| **Ping** | **neprekidno, jednom u sekundi** kroz cijelo razdoblje: latencija (prosjek, min, max), jitter i gubitak paketa po minuti te prekidi veze (3 ili više izgubljenih pingova zaredom) s početkom, krajem i trajanjem |
| **HTTP download** | brzina preuzimanja datoteke s upisanog URL-a (najviše odabrani broj MB) |
| **HTTP upload** | brzina slanja (POST) na upisani URL |
| **Oracle (listener)** | **TCP spajanje**: vrijeme spajanja na Oracle listener (server i port, zadano 1521), 5 pokušaja – prosjek, min, max i postotak neuspjelih; ne treba ništa na računalu. **tnsping**: odgovor listenera za TNS alias ili `host:port/servis` (prazno = server:port), prosjek od 3 pokušaja; treba instaliran Oracle klijent (`tnsping.exe` se traži u PATH-u, `ORACLE_HOME` i registru). Može jedno ili oboje; greške (npr. `TNS-12541`) se spremaju uz mjerenje. Rezultati su u zasebnom grafu „Oracle (ms)“ |
| **iperf3** | download i/ili upload prema vašem iperf3 serveru (IP adresa ili domena i port, zadano 5201): TCP s 1, 4 ili 8 paralelnih veza (uz broj TCP retransmisija) ili UDP zadanom brzinom (uz jitter i gubitak paketa); mjerenje traje 5, 10 ili 30 s |
| **Traceroute** | put do upisane adrese, skok po skok: IP adresa i ime (reverse DNS) svakog skoka, 3 vremena odziva i izgubljeni odgovori; najviše 30 skokova, 1 s čekanja po pokušaju. Radi vlastitim pingovima s TTL 1, 2, 3 … (ne preko `tracert.exe`, pa ne ovisi o jeziku Windowsa), ništa se ne instalira. Ako cilj nije dosegnut, mjerenje je neuspjelo uz poruku do kojeg skoka veza radi |

- **Prvo mjerenje je odmah** nakon postavljanja (zadatak se na računalu pokrene odmah), a sljedeća svakih odabranih X minuta od tog prvog. Kad je odabrano više računala, prvo mjerenje im je razmaknuto po 1 minutu (prvo računalo odmah, drugo nakon 1 min, …), da ne mjere u istoj minuti na istoj vezi ili istom iperf3 serveru.
- **Jednokratno, odmah** (Ookla, iperf3 i traceroute, samo na jednom računalu): test se izvede jednom, odmah, a rezultat se sam preuzme na server kad mjerenje završi (bez „Osvježi“). Offline računalo ga izvede kad se spoji (najviše 7 dana).
- Na istom računalu može biti više testova (npr. Ookla svakih 15 min i Mesh server svakih 30 min). Izvršavaju se jedan za drugim, nikad istovremeno; Isti test ponovno pokrenut na računalu (ista vrsta i cilj; za iperf3 isti server, port i sve postavke) samo dobije novi interval i trajanje. iperf3 testovi prema istom serveru s različitim postavkama (npr. 1 i 8 veza) rade usporedo.
- **Traceroute pri prekidu veze** (kvačica uz test Ping, zadano uključena): kad ping otkrije prekid, računalo odmah pokrene traceroute prema istoj adresi u zasebnom procesu (ping za to vrijeme radi dalje), a zatim svakih 5 minuta dok prekid traje (najviše 24 puta po prekidu). Tako se vidi do kojeg skoka veza radi (npr. do vlastitog routera, ali ne dalje).
- U grafu je popis **Traceroute** (vrijeme, cilj, povod: po rasporedu / jednokratno / pri prekidu veze, rezultat). Klik na red prikazuje skokove; zadnji skok koji odgovara je označen, a uz rutu koja se promijenila (drukčije adrese skokova nego prethodni put prema istom cilju) piše „ruta promijenjena“ i vidi se prethodna ruta. U oblačiću prekida na grafu piše rezultat traceroutea tog prekida. CSV „traceroute“ ima jedan red po skoku.
- Ping radi kao zaseban proces (zadatak `\MeshMaster Ping`: pokreće se pri paljenju računala i provjerava svakih 5 minuta, pa se nakon restarta ili prekida sam ponovno pokrene). Na računalo sprema sažetak svake minute (poslano, izgubljeno, prosjek, min, max, jitter i oznaku je li u toj minuti radio test brzine) i svaki prekid veze. Prekid koji još traje vidi se u stupcu „Stanje“.
- Uz svako mjerenje brzine sprema se i vrsta veze (žična / Wi-Fi s nazivom mreže i jačinom signala) i IP adresa. Neuspjela mjerenja (npr. nema interneta) također se spremaju.
- **Osvježi** preuzima nove rezultate s računala na server (`meshcentral-data/meshmaster-speedtest/`); **Graf** prikazuje brzinu, ping (crta prosjek, sjena min – max) i gubitak paketa kroz vrijeme (od 15 min do 30 dana ili sve; povlačenjem mišem preko grafa prikazuje se samo označeno razdoblje, a **Preuzmi PNG** sprema sliku prikazanog), prekide veze kao crvena polja te sažetak pinga (dostupnost u %, broj prekida, najdulji prekid, ukupno vrijeme bez veze, gubitak paketa). **CSV**: mjerenja brzine, ping po minuti, popis prekida i traceroute, za Excel.
- **Zaustavi** (jedan test ili sve) briše zakazani zadatak, a rezultati ostaju. **Obriši** briše rezultate na serveru odmah, a na računalu odmah ili kad se spoji. Rezultati se ne brišu sami. Kad svi testovi isteknu, računalo samo ukloni zakazane zadatke (test brzine najkasnije 5 minuta nakon isteka, ping odmah).
- Plugin dira samo svoje zadatke: `\MeshMaster Speedtest` i `\MeshMaster Ping` u korijenskoj mapi Task Schedulera koji pokreću `runner.ps1` odnosno `pinger.ps1` iz `C:\ProgramData\MeshMaster\speedtest\`. Tuđi zadatak istog imena ne briše niti prepisuje, nego javlja upozorenje.
- Offline računala dobiju postavke kad se spoje.
- Prije pokretanja prikazuje se procjena prometa. Ookla test troši onoliko koliko veza može (pri 100/100 Mbit/s oko 250 MB po mjerenju).

**Na računalu**: `C:\ProgramData\MeshMaster\speedtest\` (pristup samo SYSTEM i Administratori; ta mapa i `C:\ProgramData\MeshMaster` moraju pripadati SYSTEM-u ili Administratorima i ne smiju biti poveznice, inače se Speedtest ne pokreće): `runner.ps1`, `pinger.ps1`, `tracer.ps1`, `config.json`, `results.jsonl` (brzina), `ping.jsonl` (ping po minuti i prekidi), `trace.jsonl` (traceroute), `ping-state.json`, `runner.log`, `ping.log`, `bin\speedtest.exe`. Potreban je PowerShell 3.0 ili noviji.

**Ookla Speedtest CLI** se instalira preko wingeta (`Ookla.Speedtest.CLI`). Ako to ne uspije (npr. na Windows Serveru bez wingeta), računalo ga preuzima s MeshCentral servera: u tabu Speedtest učitajte *Speedtest CLI* za Windows (.zip ili speedtest.exe) sa stranice speedtest.net/apps/cli. Sprema se u `meshcentral-data/meshmaster-speedtest/speedtest.exe`. Plugin pri pokretanju prihvaća Ooklinu licencu (`--accept-license --accept-gdpr`); Ookla CLI se koristi prema Ooklinim uvjetima korištenja.

**iperf3**: potreban je vaš iperf3 server, npr. na Linuxu `iperf3 -s` (ili kao servis), port 5201 otvoren prema računalima. Server odjednom radi samo jedno mjerenje; ako je zauzet, računalo pokuša ponovno nakon 10 – 60 s (do 5 puta). Na računalu se iperf3 klijent instalira preko wingeta (`ar51an.iPerf3`), a ako to ne uspije, preuzima se s MeshCentral servera: u tabu Speedtest učitajte .zip s `iperf3.exe` i pripadnim DLL datotekama (npr. s github.com/ar51an/iperf3-win-builds) ili samo `iperf3.exe`. Sprema se u `meshcentral-data/meshmaster-speedtest/`, a na računalu u `bin\iperf3\`. Zadnji upisani server i port pamte se za sljedeći test.

**Na MeshCentral serveru** plugin dodaje adrese `https://<server>/meshmaster-speedtest/` (`ping`, `down`, `up`, `speedtest.exe`, `iperf3`) za računala, zaštićene ključem koji dobiju samo računala na kojima je speedtest postavljen (najviše 4 testa „Mesh server“ istovremeno), i `tool` za učitavanje speedtest.exe i iperf3 (samo prijavljeni site administrator). Adresu servera kako je vide računala upišite u polje *Adresa MeshCentral servera* i kliknite **Spremi** (dovoljno je npr. `https://mesh.firma.hr`, ostatak se doda sam). Dok adresa nije spremljena, predlaže se adresa kojom ste otvorili MeshCentral; „Pokreni“ također sprema upisanu adresu. Za test „Mesh server“ računala prihvaćaju i samopotpisani certifikat MeshCentral servera. Ako je ispred MeshCentrala reverse proxy (npr. nginx), on mora dopustiti upload od 25 MB (`client_max_body_size`).

## Pojedinačni uređaj

**Tab Details** stranice računala ima na kraju sekciju **Monitori**, u istom obliku kao MeshCentralove sekcije, u novom i u klasičnom sučelju:
- Prikazuje zadnje dohvaćene monitore tog računala (naziv, proizvođač, kod proizvoda, serijski broj, godina i tjedan proizvodnje, veličina, priključak, rezolucija) i grafičke adaptere, uz datum podataka.
- Podaci se spremaju na serveru svaki put kad se monitori dohvate: na tabu Plugins, skupnim poslom ili linkom **Osvježi** na tabu Details. Čuvaju se u `meshcentral-data/meshmaster-monitors.json`, pa se vide i kad je računalo offline.
- Sekciju vide korisnici s pravom **Device Details**. *Osvježi* / *Dohvati* imaju samo korisnici s pravom pokretanja naredbi, dok je računalo online.

Uz to, **site administratori** imaju polje *Prilagođena skripta* za pokretanje proizvoljne PowerShell / cmd / sh / bash skripte i pregled stdout/stderr i izlaznog koda. U izborniku *Spremljena skripta* su spremljene skripte za OS tog računala (uz opis): **Pokreni spremljenu** je pokreće na tom računalu, a *učitaj u polje za izmjenu* je kopira u polje, gdje se može izmijeniti prije pokretanja (izmjena se ne sprema na server).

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
