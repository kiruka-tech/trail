# Balise — trouve un parcours de trail balisé (V3)

Application web installable sur l'iPhone. Elle pose 6 questions, puis cherche des itinéraires **déjà recensés** autour d'un point : OpenStreetMap partout en France, plus des sources officielles en Isère. Elle les filtre, calcule le D+ réel sur le modèle de terrain de l'IGN et estime la durée avec ton allure. Elle affiche le trajet jusqu'au départ, la source et un niveau de confiance, puis exporte le GPX pour Garmin.

Pas de serveur, pas de compte, pas de clé d'API : tout tourne dans le navigateur.

## Nouveautés V2

- **Base d'itinéraires précalculée** (`data/`) pour Grenoble / Saint-Martin-d'Hères, Chambéry et le Haut-Jura (Longchaumois, Les Rousses). Elle est reconstruite chaque lundi par GitHub Actions (`.github/workflows/build-db.yml`, script `scripts/build-db.js`) à partir d'OpenStreetMap, du PDESI Trail de l'Isère, de Geotrek (Écrins, Haut-Jura) et du PDIPR de l'Ain. Les profils altimétriques IGN y sont déjà calculés : depuis une zone favorite, la recherche n'appelle plus Overpass ni l'altimétrie et répond en une seconde environ. Reconstruction manuelle : onglet *Actions* → *Construire la base d'itinéraires* → *Run workflow*.
- **Vue 3D** du parcours sélectionné (MapLibre, relief Terrain Tiles AWS, photo aérienne IGN ou topo) avec **survol animé**.
- Question voiture posée **en minutes uniquement**, et raccourcis vers les lieux favoris.

## Mettre en ligne (gratuit, 5 minutes)

L'application doit être servie en HTTPS. C'est indispensable pour la géolocalisation et l'installation sur l'écran d'accueil.

**Option A : Cloudflare Pages (sans Git)**
1. Crée un compte gratuit sur dash.cloudflare.com.
2. Va dans *Workers & Pages* → *Create* → *Pages* → *Upload assets*.
3. Donne un nom au projet (ex. `trouve-ton-trail`), puis glisse **le contenu** du dossier (index.html, app.js…).
4. L'adresse obtenue ressemble à `https://trouve-ton-trail.pages.dev`.

**Option B : GitHub Pages**
1. Crée un dépôt public (ex. `trail`) sur github.com.
2. Clique sur *Add file* → *Upload files*, glisse le contenu du dossier, puis *Commit*.
3. Va dans *Settings* → *Pages* → *Branch : main / root* → *Save*.
4. L'adresse obtenue ressemble à `https://<ton-pseudo>.github.io/trail/`.

**Installer sur l'iPhone :** ouvre l'adresse dans **Safari**, puis appuie sur *Partager* → *Sur l'écran d'accueil*.

Pour une mise à jour, renvoie les fichiers modifiés. L'app récupère la nouvelle version au lancement suivant.

## Ce que fait chaque réponse

| Question | Effet |
|---|---|
| Voiture : rayon + trajet max | Le rayon limite la recherche. Le trajet max s'appuie sur une zone isochrone IGN (une seule requête), puis le temps réel est calculé pour chaque résultat. |
| À pied | Départ à moins de X km. Une boucle démarre au point le plus proche de toi, un itinéraire linéaire peut partir de son milieu. |
| Durée / distance | Tolérance ±20 %. En aller-retour, l'app place le demi-tour à mi-distance. |
| Boucle / aller-retour | Une boucle a son départ et son arrivée à moins de 200 m. Un itinéraire linéaire se court en aller-retour. |
| D+ | Calculé sur le profil IGN RGE ALTI (un point tous les ~60 m, seuil de 3 m). Il est souvent un peu inférieur au D+ d'une montre GPS. |
| Terrain | Repose sur les étiquettes OSM des tronçons (`surface`, `sac_scale`, `tracktype`, `trail_visibility`, `mtb:scale`). Les parcours sans ces informations restent proposés avec la mention « terrain non renseigné ». |

**Durée estimée :** l'app compte en kilomètres-effort (km + D+/100). Elle les cale sur ta référence (réglable) : TLA Le Passipla, 21 km et 600 m D+ en 2 h 20, soit 6:40/km sur ~29 m D+/km. On obtient ≈ 5:10 par km-effort. Les terrains techniques reçoivent +8 %. La fiche donne une fourchette de −8 % à +10 %.

**Confiance (0 à 3) :** un point pour le balisage, un pour un revêtement renseigné sur au moins 60 % du tracé (ou une fiche officielle), un pour une donnée mise à jour depuis moins de 3 ans. Un tracé fragmenté retire un point.

**Avertissements :** neige ou verglas en saison au-dessus de 1000 m, épaisseur de neige modélisée au point haut (Open-Meteo, indicatif), saison de chasse, voies marquées privées dans OSM, passages T3 et plus. Chaque fiche rappelle que l'app ne garantit jamais qu'un parcours est ouvert.

## Sources (vérifiées le 8 décembre 2026)

| Source | Usage | Accès depuis le navigateur | Règles |
|---|---|---|---|
| OpenStreetMap via Overpass API | Itinéraires `route=hiking/foot/running` (hors segments « points-nœuds ») + revêtement | ✅ | ODbL. Usage loyal, environ 10 000 requêtes par jour pour l'ensemble des utilisateurs. Serveur très chargé (réponses de 30 à 60 s, erreurs 502 fréquentes) : l'app garde les données 3 jours en cache et réessaie. |
| Département de l'Isère — PDESI Trail (opendata.isere.fr) | 67 parcours trail officiels | ✅ | Licence Ouverte 2.0, mise à jour du 03/07/2025 |
| Geotrek — Parc national des Écrins | Fiches « à pied » et « trail » avec D+ et GPX | ✅ | Licence Ouverte 2.0 (jeu publié sur data.gouv.fr) |
| IGN Géoplateforme | Géocodage, altimétrie, itinéraire voiture, isochrone, fond Plan IGN | ✅ sans clé | 5 requêtes/s par IP : l'app espace ses appels |
| Open-Meteo | Neige modélisée au point haut | ✅ | Gratuit pour un usage non commercial |
| Waymarked Trails | Calque « sentiers balisés » et liens | ✅ (tuiles) | API non documentée, non utilisée pour la recherche |
| Geotrek Vercors (geo.pnr-vercors.fr) | — | ❌ refuse les appels d'autres sites | Lien externe seulement (relais possible en V2, après accord ou vérification de licence) |
| magOSM (Magellium) | — | ❌ | non utilisé |
| Komoot, Wikiloc, Outdooractive, Visorando, Strava | — | pas d'API ouverte pour cet usage | Liens externes seulement, aucune extraction |

## Limites connues

- **En Isère, une grande partie du réseau de randonnée est saisie dans OSM sous forme de « points-nœuds »** : de courts segments entre deux poteaux, pas des boucles nommées. L'app les exclut, car ce ne sont pas des itinéraires. Autour de Saint-Martin-d'Hères, on trouve ~85 itinéraires dans un rayon de 30 km.
- Les sources viennent surtout de la randonnée. La mention « courable » est une déduction à partir d'OSM, elle ne vaut pas validation.
- Overpass peut être lent ou indisponible. La première recherche dans une zone prend du temps, les suivantes passent par le cache.
- Le départ « voiture » d'une boucle OSM correspond au début du tracé dans la base, pas forcément à un parking. L'app indique la distance à la route la plus proche quand elle dépasse 300 m.

## Pistes pour la suite

1. **Toute la France :** ajouter les jeux PDIPR et `schema_randonnee` de data.gouv.fr (Cévennes, Dordogne, Gers, Doubs, Nièvre…). Une GitHub Action hebdomadaire et gratuite les convertirait en fichiers statiques par département, ce qui rendrait aussi l'app plus rapide et moins dépendante d'Overpass.
2. **Vercors et Chartreuse :** prévoir un petit relais (Cloudflare Worker, gratuit) pour les API Geotrek qui bloquent les appels directs, après vérification de leurs conditions.
3. **Boucles composées :** assembler des boucles à partir du réseau de points-nœuds balisé de l'Isère.

## Fichiers

`index.html`, `app.js` (toute la logique), `style.css`, `manifest.webmanifest` + `sw.js` (installation et fonctionnement hors ligne de l'interface), `icons/`.
