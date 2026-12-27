# OpenCode Observabilité

Voir ce que fait l’IA dans une session OpenCode : chaque demande, requête au modèle, appel
d’outil, sous-agent, permission et erreur, sur une **frise chronologique navigable** et dans
un **registre détaillé**, à la manière de Langfuse et du harness DeepSeek, avec le style
natif du panneau Contexte de Rune.

<p align="center">
  <img src="docs/panel-dark.png" width="440" alt="panneau Observabilité en thème sombre : en-tête, frise et chronologie d’une session fictive">
  <img src="docs/panel-light.png" width="440" alt="Le même panneau en thème clair">
</p>

> Toutes les captures sont rendues à partir d’une **session fictive**
> (`tests/fixtures/scenario.ts`), jamais à partir de vraies sessions.

## Vitesse des modèles, locaux et cloud

<p align="center">
  <img src="docs/panel-models.png" width="440" alt="Page Trace : carte du modèle avec moyennes et machine dépliées (données fictives)">
</p>

- **Carte du modèle**, sous l’en-tête de la trace : **écriture**, **lecture** et **premier token**
  de la dernière requête, remplissage du contexte et historique. L’écriture est estimée en direct
  seulement si le fournisseur diffuse le texte au fil de l’eau. Un prompt presque entièrement en
  cache ne permet pas de mesurer la lecture : la dernière mesure reste affichée.
- **Moyennes par modèle et machine**, repliées dans la carte : moyennes, record, médianes et pires
  cas, cache, tokens, coût, erreurs, sur la session et ses sous-agents.
- **Ma machine**, au même endroit si un modèle local a servi : VRAM, charge et température
  (`nvidia-smi`), modèles chargés par Ollama, LM Studio ou llama.cpp (quantification, contexte,
  part sur GPU ; vitesses mesurées par llama.cpp s’il est lancé avec `--metrics`).

| Surnom | Écriture (tok/s) |
|---|---|
| Tortue | moins de 10 |
| Marcheur | 10 à 30 |
| Vélo | 30 à 80 |
| Voiture | 80 à 200 |
| Fusée | 200 et plus |

**Comment lire ces chiffres.** Ils sont calculés à partir des horodatages d’OpenCode, pas par
le moteur : la lecture (tokens non mis en cache ÷ attente du premier token) inclut le réseau,
la file d’attente et le chargement du modèle, et devient trop flatteuse si le serveur ne
signale pas son cache. Rien n’est affiché quand la mesure n’aurait pas de sens (très courtes
réponses, réflexion facturée mais non diffusée). « Local » désigne un fournisseur dont
l’adresse est la machine ou le réseau privé. La sonde ne fait que des lectures (`GET`) sur ces
adresses, et sur les ports par défaut d’Ollama et de LM Studio.

## Analyse : pour régler un modèle, un harnais ou un flux de travail

<p align="center">
  <img src="docs/panel-analysis.png" width="440" alt="Page Analyse : verdict puis sections repliées, contexte ouvert (données fictives)">
  <img src="docs/panel-requests.png" width="440" alt="Page Trace : fiche d’une requête ouverte (données fictives)">
</p>

La page commence par **À surveiller**, en mots simples : réponses coupées, appel répété à
l’identique, erreurs en série, outil qui échoue souvent, cache perdu, contexte presque plein,
harnais lourd, modèle qui déborde en RAM. Le reste est replié tant qu’on ne l’ouvre pas :

- **Contexte** : ce qui remplit le dernier prompt (système, outils, résultats, messages), puis le
  détail par outil et par partie du prompt. Le total est mesuré, la répartition est **estimée**.
- **Outils** : appels, échecs, durée médiane et maximale, poids des résultats, y compris les
  appels lancés par un script (`execute`) et ceux des sous-agents.
- **Comparer** : cette session à côté d’une autre (temps de travail, tokens, erreurs, vitesses).

Dans la page **Trace** : chaque ligne **Requête** donne écriture, premier token, lecture et tokens,
et s’ouvre sur sa fiche (réglages, raison d’arrêt, cache ; pour un modèle local, machine et courbes
de charge, VRAM et température, sur les 30 dernières requêtes). Ouvrez une réponse pour la noter
**Bonne** ou **Mauvaise** ; sur une ligne `execute`, l’inspecteur liste ses appels internes.

Le cache KV n’apparaît que si llama.cpp l’expose dans `/metrics`. Le décodage spéculatif n’est
pas mesuré.

## Trace complète et export

Chaque session a un journal (`<session>.journal.jsonl`) qui n’est jamais élagué : tous les
événements avec leur contenu entier, les mesures de chaque requête, et ce que le modèle reçoit
(prompt système et outils quand ils changent, options à chaque requête). Le panneau n’affiche que
les 600 actions les plus récentes ; le journal et l’export les ont toutes.

**Exporter** (en haut de la trace) propose trois fichiers, écrits dans le dossier Téléchargements :
les réponses notées en JSONL (format de conversation pour évaluer ou entraîner), OpenTelemetry
(OTLP/JSON, sans le contenu) et la session complète, un JSON contenant la
conversation telle qu’OpenCode la garde, puis, pour la session et ses sous-agents, la trace et le
journal, les statistiques par modèle et l’état de la machine. Les sessions antérieures à cette
version n’ont pas de journal : leur conversation reste exportée en entier.

## Confidentialité et limites

- Aucun secret reconnu n’est écrit : mots de passe et clés connus de la machine (variables
  d’environnement, service OpenCode, fournisseurs), formes courantes de jetons et de clés, et
  **aucune sortie** des appels qui lisent un fichier de secrets (`.env`, clés, identifiants).
- Limite : un secret sans forme reconnaissable, affiché par une commande quelconque ou tapé dans
  une demande, peut passer. Relisez un export avant de le partager.
- La base d’OpenCode garde, elle, les conversations telles quelles.
- Un seul service OpenCode doit écrire dans le dossier des traces.
- Supprimer une session efface sa trace, son journal et ses statistiques.
- Un proxy local vers un service distant est compté comme « Local ». Si seul un résumé du
  raisonnement est diffusé, la vitesse d’écriture est surestimée.

## Ce que montre le panneau

- **En-tête** : durée, statut en toutes lettres (« En cours », « Terminé », « Arrêté sur une erreur »…),
  nombre d’actions, répartition du temps par catégorie, agent, modèle, tokens et coût.
- **Frise** : trois couloirs (Entrée, Modèle, Outils) avec les barres à leur vraie position et
  durée, pauses compressées, bandes de tours au-dessus. Les requêtes au modèle séparent
  l’attente du premier token de la génération. Mode **Séquence** : une colonne par action.
- **Chronologie** : actions groupées par tour et par requête, sous-agents imbriqués et
  dépliables, filtres Tout / Outils / Erreurs / Sous-agents, repli des tours. Les tours et actions les
  plus récents sont en haut ; le bouton ↓ / ↑ inverse le sens, et le choix est conservé.
- **Inspecteur** sous l’action choisie : statut, tour, début, durée, tokens, coût, erreur,
  entrée et sortie, navigation Précédent / Suivant.
- **Détail complet** dans une fenêtre : onglets Entrée / Sortie / Erreur, texte intégral
  (jusqu’à 200 000 caractères, chargé à la demande), lignes numérotées, sélection, copie,
  retour à la ligne, navigation entre actions.

<p align="center">
  <img src="docs/panel-inspector.png" width="440" alt="Inspecteur ouvert sous un appel d’outil en erreur">
  <img src="docs/panel-zoom.png" width="440" alt="Frise zoomée ×2 avec la barre de position">
</p>
<p align="center">
  <img src="docs/detail-dialog.png" width="640" alt="Fenêtre de détail complet d’une action">
</p>

## Navigation

| | Souris / trackpad | Tactile | Clavier (frise focalisée) |
|---|---|---|---|
| Zoomer | Ctrl/Cmd + molette, pincement, double-clic (Maj : dézoomer), boutons − + | double tape | `+` `-` ↑ ↓ |
| Tout voir | bouton **Ajuster** | | `0` ou Début |
| Défiler | glisser, balayage horizontal, Maj + molette, molette une fois zoomé, barre de position | glisser | Maj + ← → |
| Choisir une action | clic sur une barre ou une ligne | tape | ← → , Fin |
| Détail complet | double-clic sur une barre, bouton **Détail complet** | double tape | Entrée |
| Isoler un tour | clic sur sa bande (le cadre aussi) | tape | |
| Effacer | | | Échap |

Dans la fenêtre de détail : ← → action précédente / suivante, Tab onglet suivant,
`W` retour à la ligne, Ctrl+C copier.

Survoler une barre ou une ligne met en évidence son pendant dans l’autre vue et affiche son
nom, sa durée et son début sous la frise. Le statut est toujours écrit, pas seulement en
couleur ; chaque élément interactif a un libellé accessible et se focalise au clavier.

## Architecture

- **Plugin serveur** (`src/`) : écoute le bus d’événements OpenCode V2 et construit pour
  chaque session une trace avec durées, tokens, coût et erreurs. Aucune requête au
  modèle, rien n’est ajouté au contexte. RPC `erwan.opencode-observabilite` : `trace`
  (incrémental via `since`), `detail` (texte intégral d’une action), `models` (modèles de la session), `analyze`, `compare`,
  `rate`, `convert`, `export`, `machine` (sonde locale) et `stats`.
- **Stockage** : `~/.local/share/opencode-observabilite/traces/` (ou
  `$OPENCODE_OBSERVABILITE_DIR`), fichiers en `0600`, supprimer une session efface sa trace. La trace garde des aperçus bornés
  (4 000 caractères) ; le texte intégral des 300 dernières actions longues va dans un fichier
  `<session>.detail` à côté.
- **Panneau Rune** (`rune/opencode-observabilite`) : bouton en forme d’œil dans l’en-tête de
  session et panneau latéral **Observabilité**, rafraîchi automatiquement.

## Installation locale

```sh
pnpm install && pnpm build
node scripts/install-local.mjs --reload /chemin/du/projet   # --profile, --config
```

Le script recharge le service OpenCode pour les dossiers passés à `--reload` (le dossier
courant par défaut) : redémarrer Rune seul ne recharge pas les plugins serveur. Activez
ensuite « OpenCode Observabilité » dans Rune.

## Développement

`pnpm verify` lance Biome, TypeScript, Vitest et le build. Les tests sont déterministes
(horloge fixe, scénario fictif `tests/fixtures/scenario.ts`) :

- `tests/trajectory.test.ts` : le réducteur d’événements et la capture du texte intégral ;
- `tests/plugin.test.ts` : le plugin serveur avec un faux contexte OpenCode (bus, hooks,
  RPC, persistance et rechargement) ;
- `tests/rune-panel.test.ts` : le vrai `init.js` chargé avec des services Rune simulés —
  zoom, défilement, molette, pincement, glisser, tape et double tape, clavier, survol lié,
  fenêtre de détail — et instantanés de l’arbre d’interface ;
- `tests/visual/` : rendu HTML dans Chromium headless, comparaison pixel par pixel avec
  `tests/visual/baselines/` (`pnpm test:visual:update` pour régénérer) et contrôle
  qu’aucun élément ne déborde de sa zone de 260 à 440 px ;
- `tests/live/` : rendu d’une vraie session (`LIVE_SESSION=ses_… LIVE_DIRECTORY=/chemin
  pnpm test:live`), écrit dans `test-results/` qui n’est pas versionné.

Captures du README : `DOCS=1 pnpm vitest run tests/visual/docs.visual.test.ts`
(scénario fictif uniquement).

## Licence

MIT
