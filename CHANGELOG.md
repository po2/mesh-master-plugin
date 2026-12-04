# Changelog

## 0.2.0
- Skupno pokretanje (My Server → Plugins → Mesh Master): zadatak ili prilagođena skripta (Windows + Linux/macOS) na svim uređajima ili jednoj grupi.
- Offline uređaji obrađuju se kad se spoje (opcionalno); ponavljanje neuspjelih.
- Rezultati se čuvaju na serveru (`meshmaster-jobs.json`), izvoz u CSV (Excel, `;`, UTF-8).

## 0.1.0
- Prva verzija: generičko pokretanje skripti na agentu (PowerShell / cmd / sh / bash).
- Zadatak "Monitori": popis spojenih monitora (Windows WMI, Linux EDID iz /sys/class/drm, macOS system_profiler).
- Prilagođena skripta (samo za site administratore).
