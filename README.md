# LLA Radio Ö9

Live-Radio im Browser für alle Geräte im selben Netzwerk (iPhone, Mac, Windows). Ein Gerät sendet, die anderen hören live mit. Jede Aufnahme liegt danach 24 Stunden zum Abspielen und Herunterladen bereit. Alle im Raum können sie umbenennen oder vorher löschen.

- `docs/`: Website für GitHub Pages, ohne Build-Schritt
- `worker/`: Backend, ein Cloudflare Worker mit einem Durable Object pro Raum (Free-Plan)

## Lokal starten

    cd worker && npm install && npm run dev      # Backend auf :8787
    python3 -m http.server 8000 -d docs          # Website auf http://localhost:8000

`npm test` in `worker/` prüft Live-Ton, Upload, Download, Umbenennen, Raumtrennung und Löschung.

## Veröffentlichen

1. `cd worker && npx wrangler login && npm run deploy`
2. Die ausgegebene `workers.dev`-Adresse oben in `docs/app.js` bei `API` eintragen.
3. Auf GitHub pushen, dann Settings > Pages > Branch `main`, Ordner `/docs`.

## Grenzen

- „Selbes Netzwerk“ heißt: gleiche öffentliche IPv4 oder gleiches IPv6-/64-Netz. VPN, iCloud Privat-Relay oder gemischtes IPv4/IPv6 können Geräte trennen. In großen Netzen (Schule) schützt nur der Raumcode, also keinen leicht erratbaren nehmen.
- Der Ton läuft über Cloudflare, nicht direkt von Gerät zu Gerät.
- Es sendet immer nur ein Gerät pro Raum. Eine Aufnahme endet automatisch bei 45 MB (rund 90 Minuten).
- Auf dem iPhone muss die Seite offen und der Bildschirm an bleiben.
