# Changelog

## 0.18.1
- Ispravak: na kartici *Spremljene skripte* polje za odabir datoteke više ne zauzima cijeli red, pa su *Naziv*, *Opis* i *Učitaj na server* opet u istom redu. Polja za datoteku (i na Speedtestu, u *Postavkama*) imaju istu visinu kao ostala polja, a „Choose File“ i ime datoteke su okomito centrirani.

## 0.18.0
- **Pokretanje na više računala** – nova organizacija stranice, s manje skrolanja (kao Speedtest). Funkcije i tekstovi su ostali isti.
  - Podkartice **Poslovi** (otvara se prva), **Novo pokretanje** i **Spremljene skripte**.
  - *Poslovi*: traka s gumbom *Novo pokretanje* ostaje na mjestu, a pomiče se samo tablica poslova (naslovi stupaca ostaju vidljivi).
  - *Novo pokretanje*: zadatak i njegove opcije, računala, *Offline računala obradi kad se spoje* te *Pokreni* i *Odustani*. Nakon pokretanja odmah se otvaraju rezultati novog posla.
  - *Spremljene skripte*: učitavanje skripte i tablica skripti. *Pokreni…* prelazi na *Novo pokretanje* s odabranom skriptom.
  - **Rezultati posla** otvaraju se umjesto popisa poslova, s trakom: *← Natrag na poslove*, naziv posla, filtar, *Preuzmi CSV*, *Ponovi neuspjele*, *Zaustavi* (kad se posao može zaustaviti) i napredak.
  - Nakon F5 otvara se ista podkartica, odnosno rezultati istog posla s istim filtrom.

## 0.17.0
- **Speedtest** – nova organizacija stranice, s manje skrolanja. Funkcije i tekstovi su ostali isti.
  - Podkartice **Računala** (otvara se prva), **Novi speedtest** i **Postavke**.
  - *Računala*: traka s gumbima *Novi speedtest* i *Osvježi rezultate*, pretragom i CSV-om svih računala ostaje na mjestu, a pomiče se samo tablica (naslovi stupaca ostaju vidljivi). Stupac *Testovi* prikazuje samo vrstu i interval testa; puni opis i datumi su u oblačiću kad pokazivač miša stoji na testu, a ✕ zaustavlja test. Akcije su *Graf*, *Osvježi*, *Zaustavi sve* i *Obriši*.
  - *Novi speedtest*: računala, testovi, procjena prometa i *Pokreni*. Nakon pokretanja stranica se vraća na popis računala s porukom.
  - *Postavke*: adresa MeshCentral servera te učitavanje Ookla speedtest.exe i iperf3.
  - **Graf** se otvara umjesto popisa, s trakom: *← Natrag na računala*, ime računala, razdoblje, *Osvježi*, *Preuzmi PNG* i CSV tog računala.
  - Nakon F5 otvara se ista podkartica, odnosno isti graf s istim razdobljem.

## 0.16.1
- **Speedtest** – novi izgled, kao MeshCentralove stranice i tab *Pokretanje na više računala*. Funkcije i tekstovi su ostali isti.
  - Stranica preuzima MeshCentralove stilove, pa prati odabranu temu, svijetli/tamni način i vlastiti CSS, u novom i u klasičnom sučelju.
  - Gumbi, izbornici i polja u MeshCentralovom stilu, i u redovima testova koji se dodaju. Tablice su kao popisi u MeshCentralu, bez okvira oko ćelija.
  - Dijelovi *Novi speedtest*, *Računala sa speedtestom*, graf, *Ookla speedtest.exe* i *iperf3* imaju naslove umjesto sivih okvira; gumbi su u trakama kao u MeshCentralu.
  - Grafovi (osi, mreža, tekst, oblačić s vrijednostima) prate boje teme, a *Preuzmi PNG* koristi pozadinu i boju teksta stranice.

## 0.16.0
- **Pokretanje na više računala** – novi izgled, kao MeshCentralove stranice. Funkcije i tekstovi su ostali isti.
  - Stranica preuzima MeshCentralove stilove, pa prati odabranu temu, svijetli/tamni način i vlastiti CSS, u novom i u klasičnom sučelju.
  - Gumbi, izbornici i polja u MeshCentralovom stilu (*Pokreni* je plavi gumb), a tablice kao popisi u MeshCentralu, bez okvira oko ćelija.
  - Na vrhu je traka s izborom zadatka, gumbom *Pokreni* i opcijom za offline računala. Ispod su dijelovi *Računala*, *Spremljene skripte*, *Poslovi* i rezultati odabranog posla, s naslovima umjesto sivih okvira.
  - Stranica koristi cijelu visinu prozora.
- Kartice na vrhu (Pokretanje na više računala, Serijski brojevi računala, Speedtest) izgledaju kao MeshCentralove kartice, na sve tri stranice. Sadržaj kartice Speedtest još nije mijenjan.

## 0.15.1
- **Sigurnosni ispravak (Speedtest):** mapa `C:\ProgramData\MeshMaster\speedtest` i `C:\ProgramData\MeshMaster` iznad nje smiju pripadati samo SYSTEM-u ili Administratorima, ne smiju biti poveznice (junction / simbolička veza) i samo oni imaju prava na njih. Prije je običan korisnik mogao unaprijed napraviti mapu `C:\ProgramData\MeshMaster` i podmetnuti skriptu koju zadatak pokreće kao SYSTEM. Ako mapa nije ispravna, Speedtest se ne pokreće i javlja se zašto. Brisanje mape nikad ne slijedi poveznice.

## 0.15.0
- **Tab Details** stranice računala: nova sekcija **Monitori** na kraju, u istom obliku kao MeshCentralove sekcije (novo i klasično sučelje).
  - Prikazuje zadnje dohvaćene monitore (naziv, proizvođač, serijski broj, proizveden, veličina, priključak, rezolucija) i grafičke adaptere, uz datum podataka.
  - Server pamti zadnji rezultat svakog računala kad god se monitori dohvate (tab Plugins, skupni posao ili *Osvježi* na tabu Details), u `meshcentral-data/meshmaster-monitors.json`. Podaci se vide i kad je računalo offline.
  - Vide je korisnici s pravom *Device Details*. *Osvježi* imaju korisnici s pravom pokretanja naredbi, dok je računalo online.

## 0.14.1
- Ispravak: dok je otvoren Mesh Master, u lijevom izborniku novog sučelja više nije označena i ikona *My Devices* (ili stranica s koje ste došli), nego samo ikona Mesh Mastera.

## 0.14.0
- **Serijski brojevi računala** – tab je uređen kao u pluginu Mesh Master - Serial Numbers (0.4.2), a tekstovi su ostali na hrvatskom:
  - Izgled kao MeshCentralova stranica My Users. Stranica prati odabranu temu, svijetli/tamni način i vlastiti CSS, u novom i u klasičnom sučelju.
  - Alatna traka ostaje na mjestu, a pomiče se samo tablica, koja koristi cijelu visinu prozora. U novom sučelju su manja slova i zbijeniji redovi.
  - Računala imaju ikone kao u popisu uređaja, a offline računala sivu ikonu. OS je u vlastitom stupcu, pa je svako računalo u jednom redu.
  - Nova ikona **Stupci** za izbor stupaca, koji se pamti u pregledniku. Mogu se prikazati i *Asset tag* i *UUID*.
  - Datum se prikazuje u formatu preglednika.
  - Kod greške baze korisnik vidi općenitu poruku, a detalji su samo u logu servera. Podaci se iz baze čitaju najviše jednom u 10 sekundi.
- Naslov panela Mesh Master u novom sučelju izgleda kao naslov stranice My Devices, na svim tabovima.
- Tabovi *Pokretanje na više računala* i *Speedtest* nisu mijenjani.

## 0.13.0
- Pokretanje na više računala: **spremljene skripte** na serveru.
  - Učitava se datoteka `.ps1`, `.bat`, `.cmd` ili `.sh` (najviše 1 MB). Naziv se preuzima iz imena datoteke i može se promijeniti; opis je neobavezan.
  - Skripta s istim nazivom zamjenjuje staru uz potvrdu. Upisana prilagođena skripta može se spremiti linkom „spremi kao skriptu na server“.
  - U popisu su *Pokreni…*, *Pregledaj*, *Preuzmi*, *Uredi* (naziv i opis) i *Obriši*.
  - Novi zadatak „Spremljena skripta“. Posao pamti kopiju skripte iz trenutka pokretanja.
- **Odabir računala kao na Speedtestu**: grupa, pretraga po imenu, kvačice s oznakom online/offline, *označi sve* / *ništa* i broj odabranih, za sve zadatke umjesto izbora jedne grupe. Za spremljenu skriptu prikazuju se samo računala s odgovarajućim OS-om. U popisu poslova piše npr. „Ured · 5 računala“ ili „3 grupe · 12 računala“.
- Pojedino računalo → Plugins → Mesh Master: u *Prilagođenoj skripti* novi izbornik spremljenih skripti za OS tog računala, s gumbom „Pokreni spremljenu“ i linkom „učitaj u polje za izmjenu“.

## 0.12.1
- Ispravak: traceroute rezultati nisu se preuzimali s računala na server, pa su graf i CSV „traceroute“ bili prazni. Na računalu su se ispravno spremali. Nakon nadogradnje „Osvježi“ preuzme i sve dosadašnje.

## 0.12.0
- Speedtest: novi test **Traceroute** prema IP adresi ili domeni: za svaki skok IP adresa, ime (reverse DNS), 3 vremena odziva i izgubljeni odgovori, najviše 30 skokova. Radi vlastitim pingovima s rastućim TTL-om (ne preko `tracert.exe`, pa ne ovisi o jeziku Windowsa); na računalu se ništa ne instalira. Pokreće se:
  - **jednokratno, odmah** na jednom računalu (rezultat se sam preuzme),
  - **svakih X minuta kroz Y dana** kao ostali testovi,
  - **automatski pri prekidu veze**: nova kvačica „traceroute pri prekidu“ uz test Ping (zadano uključena). Na početku prekida i zatim svakih 5 min dok traje (najviše 24 puta), u zasebnom procesu pa ping radi dalje.
- Ako cilj nije dosegnut, mjerenje je neuspjelo uz poruku do kojeg skoka veza radi.
- Graf: novi popis **Traceroute** ispod grafova. Klik na red prikazuje skokove s označenim zadnjim skokom koji odgovara i, kad se ruta promijenila, prethodnu rutu uz istaknute razlike („ruta promijenjena“). U oblačiću prekida piše rezultat traceroutea tog prekida. Popis je i u PNG slici.
- U popisu računala: broj preuzetih traceroutea i zadnji rezultat. Novi CSV „traceroute“ (jedan red po skoku), za jedno ili sva računala. „Obriši“ briše i traceroute.
- Ping test ponovno pokrenut s istom adresom samo uključi ili isključi traceroute pri prekidu.

## 0.11.1
- Speedtest: pretraga po imenu računala u odabiru računala za novi test i u tablici „Računala sa speedtestom“. Velika i mala slova i dijakritici (č, ć, š, ž, đ) nisu bitni. U odabiru radi zajedno s grupom, a „označi sve“ / „ništa“ djeluju samo na prikazana računala. U tablici piše „prikazano X od Y“, a pretraga ostaje i nakon automatskog osvježavanja.

## 0.11.0
- Speedtest: **jednokratno mjerenje** za Ookla i iperf3 test (u izborniku intervala „jednokratno, odmah“). Može se pokrenuti samo na jednom računalu. Zadatak se na računalu pokrene odmah, test se izvede jednom, a rezultat se sam preuzme na server kad mjerenje završi. U popisu piše „jednokratno · čeka izvršavanje“ ili „izvršeno …“. Offline računalo ga izvede kad se spoji (najviše 7 dana).
- **Prvo mjerenje odmah** za sve testove s intervalom: zadatak se pokrene odmah nakon postavljanja, a sljedeća mjerenja su svakih X minuta od prvog (prije je prvo mjerenje bilo nakon nasumičnih 1 – X minuta). Kad je odabrano više računala, prvo mjerenje im je razmaknuto po 1 minutu.
- Mjerenja se izvode u minuti u kojoj su na redu (prije su mogla kasniti do 5 minuta).

## 0.10.0
- Speedtest: novi test **Oracle (listener)** prema Oracle serveru (IP adresa ili domena i port, zadano 1521), s intervalom 5 – 60 min kroz najviše 30 dana kao ostali testovi:
  - **TCP spajanje** na listener, 5 pokušaja: prosjek, min, max i postotak neuspjelih. Na računalu ne treba ništa.
  - **tnsping** za TNS alias ili `host:port/servis` (prazno = server:port), prosjek od 3 pokušaja. Treba instaliran Oracle klijent; `tnsping.exe` se traži u PATH-u, `ORACLE_HOME` i registru. Ako ga nema, mjerenje je neuspjelo s porukom „Oracle klijent (tnsping.exe) nije pronađen na računalu“.
  - Može se odabrati jedno ili oboje. Greške (npr. `TNS-12541`, isteklo vrijeme) spremaju se uz mjerenje.
- Novi graf **Oracle (ms)**: TCP spajanje (crta prosjek, sjena min – max) i tnsping (isprekidana crta), uz neuspjela mjerenja. CSV ima nove stupce za Oracle TCP spajanje (prosjek, min, max) i tnsping.
- Graf pinga se ne prikazuje kad nema ping podataka. Skala grafa više ne reže vrijednosti koje nemaju sjenu min – max.

## 0.9.1
- Speedtest: na istom računalu može raditi više iperf3 testova prema istom serveru i portu s različitim postavkama (broj paralelnih veza, UDP brzina, smjer, trajanje). Prije je novi test s istim serverom, portom i protokolom zamijenio stari. Ponovno pokretanje potpuno istih postavki i dalje samo mijenja interval i trajanje.

## 0.9.0
- Speedtest: novi test **iperf3** prema vašem iperf3 serveru. U sučelju se upisuje IP adresa ili domena i port (zadano 5201), a zadnji upisani server se pamti. Bira se TCP (1, 4 ili 8 paralelnih veza) ili UDP zadanom brzinom (1 – 1000 Mbit/s), smjer (download, upload ili oboje) i trajanje mjerenja (5, 10 ili 30 s), uz interval 5 – 60 min kroz najviše 30 dana kao ostali testovi.
- Bilježi se brzina, za TCP broj retransmisija, a za UDP jitter i gubitak paketa. Rezultati su u grafu brzine (vrijednosti u oblačiću) i u CSV-u (novi stupac „TCP retransmisije“).
- Ako je iperf3 server zauzet drugim mjerenjem, računalo pokuša ponovno nakon 10 – 60 s, najviše 5 puta.
- iperf3 klijent se na računalo instalira preko wingeta (ar51an.iPerf3), a ako to ne uspije, preuzima se s MeshCentral servera. U tabu Speedtest može se učitati .zip s iperf3.exe i DLL datotekama ili samo iperf3.exe.

## 0.8.0
- Speedtest graf: novi rasponi 15 min, 30 min, 1 h, 3 h, 6 h, 12 h i 15 dana (uz 24 h, 3, 7, 30 dana i sve). Ako su zadnji preuzeti podaci stariji, to piše ispod grafa.
- Označavanje razdoblja: povucite mišem preko bilo kojeg grafa i svi grafovi te sažetak pinga prikazuju samo to razdoblje. Unutar njega može se ponovno označavati. „Prikaži sve“ ili dvoklik vraća odabrani raspon.
- **Preuzmi PNG**: slika onoga što je trenutno prikazano (naziv računala i razdoblje, legenda, sažetak pinga, svi grafovi), u dvostrukoj rezoluciji.

## 0.7.2
- Speedtest: u stupcu „Zadnje mjerenje“ za neprekidni ping prikazuje se zadnja preuzeta minuta po adresi (prosjek i gubitak paketa), a u stupcu „Mjerenja“ koliko je ping praćen i broj prekida. Prije su ti stupci brojali samo testove brzine, pa je za ping pisalo „još nema“ i „0“.
- Graf počinje tamo gdje počinju podaci (najmanje 15 minuta), pa se vidi i ping koji radi tek nekoliko minuta. Kad je točaka malo, crtaju se i točke.
- „Zakazani zadatak: nema“ više se ne prikazuje na računalima na kojima radi samo ping (ping ima svoj zadatak i stanje „Ping radi“).

## 0.7.1
- Speedtest: gumb **Spremi** uz adresu MeshCentral servera. Adresa se sprema na server odmah (za sve administratore i nakon restarta), bez pokretanja testa. Ispod polja piše je li adresa spremljena, izmijenjena ili samo predložena (adresa kojom je MeshCentral otvoren u pregledniku). „Pokreni“ i dalje sprema upisanu adresu.
- Adresa se može upisati i skraćeno (npr. `https://mesh.firma.hr`); plugin sam doda `/meshmaster-speedtest/`.

## 0.7.0
- Speedtest: **Ping je sada neprekidan** – jedan ping u sekundi kroz cijelo razdoblje testa (zamjenjuje dosadašnji ping svakih X minuta). Radi kao zaseban proces sa svojim zakazanim zadatkom `\MeshMaster Ping` koji se pokreće pri paljenju računala i provjerava svakih 5 minuta, pa se nakon restarta sam nastavi. Na kraju razdoblja sam se zaustavi i ukloni svoj zadatak.
- Na računalu se sprema sažetak svake minute (poslano, izgubljeno, prosjek, min, max, jitter, je li u toj minuti radio test brzine) i svaki **prekid veze** (3 ili više izgubljenih pingova zaredom) s početkom, krajem i trajanjem.
- Graf: ping kao crta prosjeka sa sjenom min – max, novi graf gubitka paketa, prekidi veze kao crvena polja na svim grafovima i sažetak (dostupnost u %, broj prekida, najdulji prekid, ukupno bez veze, gubitak paketa, prosjek / min / max pinga).
- Stupac „Stanje“ pokazuje radi li ping na računalu i prekid koji još traje. CSV je podijeljen na brzinu, ping po minuti i prekide.

## 0.6.2
- Speedtest: plugin dira samo svoj zakazani zadatak. Traži se samo u korijenskoj mapi Task Schedulera (`\MeshMaster Speedtest`) i briše ili prepisuje samo ako pokreće `C:\ProgramData\MeshMaster\speedtest\runner.ps1`. Tuđi zadatak istog imena ostaje netaknut, a u stupcu „Stanje“ i u `runner.log` javlja se upozorenje.
- Speedtest: vanjski programi (winget, schtasks, icacls) više ne prekidaju skriptu kad nešto ispišu u stderr. Prije je zbog toga instalacija preko wingeta mogla bespotrebno završiti greškom.
- Ako se ne mogu postaviti prava na mapu speedtesta na računalu, postavljanje se prekida (skripta koja radi kao SYSTEM ne smije biti izmjenjiva običnim korisnicima).

## 0.6.1
- Ispravak: u tabu Speedtest odabir računala nije se pamtio, pa je „Pokreni“ javljao „Odaberite računala.“

## 0.6.0
- Novi tab **Speedtest** (Windows): mjerenje brzine veze svakih X minuta (5 – 60) kroz Y dana (do 30) na odabranim računalima. Testovi: Ookla speedtest.net, Mesh server, Ping, HTTP download, HTTP upload. Više testova na istom računalu izvršava se jedan za drugim.
- Testove izvršava samo računalo iz Task Schedulera, a rezultati se spremaju lokalno. **Osvježi** ih preuzima na server, uz graf brzine i pinga kroz vrijeme te CSV. Rezultati se brišu samo na zahtjev.
- Ookla Speedtest CLI se instalira preko wingeta, a ako to ne uspije, preuzima se s MeshCentral servera (u tabu Speedtest može se učitati Ooklin .zip).

## 0.5.3
- Ispravak: nakon osvježavanja stranice (F5) Mesh Master otvoren iz bočnog izbornika i dalje je ponekad ostajao na praznoj stranici „My Server Plugins“. Plugin sada nakon učitavanja stranice još nekoliko sekundi sam provjerava je li prikazana prazna stranica pluginova i ponovno otvara Mesh Master, neovisno o tome javi li mu MeshCentral promjenu stranice.
- Otvaranje Mesh Mastera više ne pada ako podaci o korisniku još nisu učitani.

## 0.5.2
- Ispravak: osvježavanje stranice (F5) dok je Mesh Master otvoren ostavljalo je praznu stranicu „My Server Plugins -“. Mesh Master se sada ponovno otvori na istom tabu i na isti način (iz bočnog izbornika ili s popisa pluginova).

## 0.5.1
- Ikona u bočnom izborniku odvojena je razmakom umjesto crtom.

## 0.5.0
- Ikona Mesh Master na dnu bočnog izbornika MeshCentrala (odvojena crtom), za sve korisnike, u novijem i klasičnom sučelju. Administratori dobiju stranicu s tabovima, ostali korisnici pretragu serijskih brojeva.
- Uklonjen gumb „Serijski brojevi“ s popisa uređaja.

## 0.4.3
- Novi opis plugina: „Pokreće skripte na udaljenim računalima i prikazuje rezultate u MeshCentral sučelju.“

## 0.4.2
- Tabovi na stranici serijskih brojeva prikazuju se odmah (prije su se pojavljivali tek kad se učitaju podaci).

## 0.4.1
- Stranica Mesh Master ima tabove „Pokretanje na više računala“ i „Serijski brojevi računala“ (za administratore; ostali korisnici vide samo serijske brojeve).

## 0.4.0
- Pretraga serijskih brojeva računala: gumb „Serijski brojevi“ na popisu uređaja, za sve korisnike (svatko vidi računala na koja ima pravo Device Details). Serijski broj BIOS-a, kućišta i ploče, proizvođač, model; pretraga po dijelu broja, CSV. Podaci iz MeshCentralove baze (kartica Details), uključujući offline računala.

## 0.3.6
- Ispravak: kartica Mesh Master na stranici uređaja nije se mogla scrollati kad je rezultat viši od prozora (MeshCentralov stupac ima overflow:hidden). Kartica sada ima vlastiti scroll do dna prozora.

## 0.3.5
- Ispravak: PowerShell UDP relay nije primao upite preko stdina na Windowsima („bez izvještaja“). Upiti sada idu preko lokalne TCP veze (127.0.0.1), a relay ih čita bez asinkronih poziva.
- Greške PowerShella tijekom skeniranja prikazuju se u dijagnostici.

## 0.3.4
- Ispravak: PowerShell UDP relay se nije pokretao („-EncodedCommand is not properly encoded“) jer agent skraćuje predug naredbeni redak. Skripta se sada zapisuje u privremenu .ps1 datoteku i pokreće s -File (kao ostale skripte), a datoteka se nakon skeniranja briše.
- Socket agenta (rezervni način) veže se izričito na IPv4 (0.0.0.0) i javlja ako se zatvori.

## 0.3.3
- PowerShell UDP relay koristi zaseban socket povezan (Connect) na svaki pisač, kao ručni test koji radi; neki firewalli propuštaju odgovore samo povezanom socketu.
- Relay javlja koliko je upita primio i poslao, koliko je bilo grešaka i koliko je odgovora stiglo (prikazano u dijagnostici).

## 0.3.2
- Ispravak: na Windows računalima skeniranje pisača nije primalo nijedan SNMP odgovor. Windows UDP socket ICMP „port unreachable“ od skeniranih računala bez SNMP-a javlja kao grešku pri primanju (WSAECONNRESET) i socket agenta nakon toga ne prima pakete. Na Windowsima UDP sada šalje i prima mali PowerShell proces s isključenim tim ponašanjem (SIO_UDP_CONNRESET); ako se ne pokrene, koristi se socket agenta.
- Dijagnostika prikazuje i koji je UDP način korišten.

## 0.3.1
- Skeniranje pisača: dijagnostika (broj poslanih SNMP upita i primljenih odgovora, koji su uređaji odgovorili) i savjeti kad se ništa ne pronađe.
- Odgovori se povezuju samo po ID-u zahtjeva (oblik adrese pošiljatelja nije isti na svim platformama agenta).
- Ako uređaj odbije SNMP v2c upit s više OID-ova, ponovno se pita jedan po jedan.

## 0.3.0
- Novi zadatak "Pisači u mreži (SNMP)": agent skenira lokalnu mrežu (ili zadane raspone) i dohvaća proizvođača, model, serijski broj, broj ispisa, tonere, lokaciju i MAC (SNMP v1/v2c, Printer-MIB + vrijednosti proizvođača).
- Dostupno na kartici uređaja i u skupnom pokretanju; CSV spaja isti pisač koji je pronašlo više računala.

## 0.2.0
- Skupno pokretanje (My Server → Plugins → Mesh Master): zadatak ili prilagođena skripta (Windows + Linux/macOS) na svim uređajima ili jednoj grupi.
- Offline uređaji obrađuju se kad se spoje (opcionalno); ponavljanje neuspjelih.
- Rezultati se čuvaju na serveru (`meshmaster-jobs.json`), izvoz u CSV (Excel, `;`, UTF-8).

## 0.1.0
- Prva verzija: generičko pokretanje skripti na agentu (PowerShell / cmd / sh / bash).
- Zadatak "Monitori": popis spojenih monitora (Windows WMI, Linux EDID iz /sys/class/drm, macOS system_profiler).
- Prilagođena skripta (samo za site administratore).
