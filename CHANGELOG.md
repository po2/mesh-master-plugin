# Changelog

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
