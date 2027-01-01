# Ideje za kasnije

Odgođeni prijedlozi, zapisani da se ne izgube. Ništa od ovoga nije napravljeno.

## Prava po dijelovima plugina (MeshCentral Plugin Permissions)

MeshCentral 1.3.2 ima vlastiti sustav prava za pluginove: **My Server → Plugins → Permissions** (prozor *Plugin Permissions*, tabovi Global / Meshes / Nodes).
- Za svako pravo koje plugin prijavi dodjeljuje se *dozvoljeno* ili *zabranjeno* korisnicima i grupama korisnika.
- Pravo se može postaviti globalno, za grupu uređaja ili za pojedino računalo. Redoslijed je: računalo → grupa uređaja → globalno → zadano.
- Site administratori uvijek imaju sva prava.
- U sam prozor *Device group permissions* pluginovi ne mogu dodavati kvačice.

Plugin prava prijavljuje s `parent.registerPermissions('meshmaster', { kljuc: { title, desc, default } })` i provjerava ih na serveru s `parent.checkPluginPermission(user, 'meshmaster', kljuc, nodeId, meshId)` ili `parent.getAccessPermissions(...)` (vidi `pluginHandler.js` u MeshCentralu).

Prijedlog prava:

| Pravo | Što dozvoljava |
|---|---|
| Monitori | tab Plugins → Monitori i sekcija Monitori na tabu Details |
| Pisači u mreži (SNMP) | skeniranje pisača s tog računala |
| Serijski brojevi računala | pretraga serijskih brojeva, samo za računala iz grupa za koje je pravo dano |

- Prava se dodaju na postojeća MeshCentralova prava (Device Details, Remote Command), ne zamjenjuju ih.
- Bez prava se sekcija ne prikazuje, a server odbija zahtjev.
- Prilagođene i spremljene skripte, skupno pokretanje i Speedtest ostaju samo za site administratore.

Otvorena pitanja:
1. Zadana vrijednost dok nitko ništa ne podesi: *dozvoljeno* (kao sada) ili *zabranjeno*?
2. Je li popis prava dobar, npr. treba li odvojiti gledanje monitora od dohvaćanja s računala?
3. Treba li i plugin Mesh Master - Serial Numbers dobiti isto pravo?

## Tab Details: ostale sekcije

Uz sekciju Monitori (napravljeno u 0.15.0) predložene su i ove:
- Speedtest: je li postavljen, do kada traje, zadnje mjerenje, dostupnost pinga i broj prekida, link na graf.
- Pisači u mreži: zadnji SNMP rezultat s tog računala.
- Poslovi Mesh Mastera: zadnja pokretanja skripti na tom računalu, s rezultatom i tko ih je pokrenuo.

## Oracle test, opcija C

Prijava u bazu i testni upit. Opcije A i B su napravljene, a C je odgođena.
