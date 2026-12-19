#!/usr/bin/env python3
"""Archive La Gerbe pour le tableau de bord (sans mode « Rejouer », retiré).

Lit les messages ntfy des 12 dernières heures et entretient deux dossiers :
  - replays/moves/<date>.json : mouvements des créneaux (historique de la grille dispo)
  - replays/feed/<date>.json  : nos réservations récentes (amorçage du direct)
"""
import json, os, re, sys, urllib.request
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

TOPICS = "laressourcerie,laressourcerie-dispo,laressourcerie-hist"
URL = f"https://ntfy.sh/{TOPICS}/json?poll=1&since=12h"
OUT = os.path.join(os.path.dirname(__file__), "..", "replays")
PARIS = ZoneInfo("Europe/Paris")
RACE = {"choice", "form", "book", "free", "cancel", "relay", "relayround", "relaydone"}
START = {"choice", "form"}          # un moment d'activité doit contenir au moins un choix ou un formulaire
GAP = 5 * 60                        # au-delà de 5 min sans activité, c'est un autre moment
CAP = 10 * 60                       # plafond : 10 min après le premier événement
BEFORE, AFTER = 60, 60              # marge avant / après


def tag(msg):
    m = re.search(r"#lg ([^\n]+)", msg or "")
    if not m:
        return None
    o = {}
    for kv in m.group(1).split(" "):
        if "=" in kv:
            k, v = kv.split("=", 1)
            o[k] = v
    return o


def main():
    if os.environ.get("NTFY_FILE"):            # test hors ligne
        lines = open(os.environ["NTFY_FILE"], encoding="utf-8").read().splitlines()
    else:
        with urllib.request.urlopen(URL, timeout=60) as r:
            lines = r.read().decode("utf-8").splitlines()
    msgs = []
    for l in lines:
        try:
            m = json.loads(l)
        except Exception:
            continue
        if m.get("event") == "message":
            msgs.append({k: m.get(k) for k in ("id", "time", "topic", "title", "message")})
    msgs.sort(key=lambda m: m["time"])

    os.makedirs(OUT, exist_ok=True)
    archive_moves(msgs)     # ancien relevé laressourcerie-dispo (muet depuis le 09/12)
    archive_snapmoves(msgs) # replays/moves/<date>.json : mouvements pris dans les snapshots d'obs1
    archive_feed(msgs)      # replays/feed/<date>.json : amorçage du tableau en direct
    return 0


# ===== Mouvements des créneaux (relevés d'obs1), un fichier par séance : replays/moves/<date>.json =====
MVFROM = 1793538353463              # premier relevé correct (v22m.1)
MOVES = os.path.join(OUT, "moves")
MOVES_CAP = 1000                    # garde-fou par séance


def _arr(v):
    return v if isinstance(v, list) else ([] if v == "absent" else None)


def _glitch(z, oa):
    """Tous les horaires lus « absent » d'un coup alors que le relevé de référence montrait des numéros libres : fausse lecture."""
    x = z.get("x") or {}
    return bool(x) and all(v == "absent" for v in x.values()) and any(isinstance(v, list) and v for v in (oa or {}).values())


def archive_moves(msgs):
    os.makedirs(MOVES, exist_ok=True)
    lastp = os.path.join(MOVES, "_last.json")
    last = None
    if os.path.exists(lastp):
        with open(lastp, encoding="utf-8") as f:
            last = json.load(f)
    rel = []
    for m in msgs:
        if m["topic"] != "laressourcerie-dispo":
            continue
        try:
            x = json.loads(m["message"])
        except Exception:
            continue
        if x.get("t", 0) < MVFROM or (last and x["t"] <= last["t"]):
            continue
        rel.append(x)
    rel.sort(key=lambda x: x["t"])
    new = {}
    prev = last
    for x in rel:
        if prev:
            pa = {z["d"]: (z.get("x") or {}) for z in prev.get("days", [])}
            pz = {z["d"]: z for z in prev.get("days", [])}
            for z in x.get("days", []):
                oa = pa.get(z["d"])
                if oa is None or not z.get("x"):
                    continue
                if _glitch(z, oa):   # lecture « tout complet » d'obs1 : relevé ignoré pour cette séance
                    continue
                for h, nv in z["x"].items():
                    N, O = _arr(nv), _arr(oa.get(h))
                    if N is None or O is None:
                        continue
                    zp = pz.get(z["d"]) or {}
                    seen = None if (zp.get("va") or "v" not in zp) else (zp.get("v") or {}).get(h, [])
                    lib = [n for n in N if n not in O and (seen is None or n in seen)]   # une première apparition n'est pas un désistement
                    pri = [n for n in O if n not in N]
                    for k, ns in (("lib", lib), ("pri", pri)):
                        if ns:
                            new.setdefault(z["d"], []).append({"t": x["t"], "d": z["d"], "h": h, "k": k, "n": ns})
        # un relevé partiel (moins de jours que le précédent) ne remplace pas l'état de référence pour les jours absents
        if prev:
            keep = {z["d"]: z for z in prev.get("days", [])}
            for z in x.get("days", []):
                if _glitch(z, (keep.get(z["d"]) or {}).get("x") or {}):
                    continue
                keep[z["d"]] = z
            today = datetime.fromtimestamp(x["t"] / 1000, PARIS).strftime("%Y-%m-%d")
            prev = {"t": x["t"], "days": sorted((z for z in keep.values() if z["d"] >= today), key=lambda z: z["d"])}
        else:
            prev = {"t": x["t"], "days": x.get("days", [])}
    changed = 0
    for d, mv in new.items():
        path = os.path.join(MOVES, d + ".json")
        old = []
        if os.path.exists(path):
            with open(path, encoding="utf-8") as f:
                old = json.load(f)
        keys = {(m["t"], m["h"], m["k"]) for m in old}
        mv = [m for m in mv if (m["t"], m["h"], m["k"]) not in keys]
        if mv:
            allm = sorted(old + mv, key=lambda m: m["t"])[-MOVES_CAP:]
            with open(path, "w", encoding="utf-8") as f:
                json.dump(allm, f, ensure_ascii=False, separators=(",", ":"))
            changed += 1
            print("mouvements", d, "+", len(mv))
    if prev and (not last or prev["t"] != last["t"]):
        # on ne garde que les jours encore à venir dans l'état de référence
        with open(lastp, "w", encoding="utf-8") as f:
            json.dump(prev, f, ensure_ascii=False, separators=(",", ":"))
    return changed


def archive_snapmoves(msgs):
    """Mouvements lus par obs1 (liste mv des messages « obs1 snapshot » sur laressourcerie).
    Chaque snapshot porte les 25 derniers : en les cumulant on retrouve tout, nuit comprise."""
    os.makedirs(MOVES, exist_ok=True)
    new = {}
    for m in msgs:
        if m["topic"] != "laressourcerie" or not (m["message"] or "").startswith("#lgsnap "):
            continue
        try:
            snap = json.loads(m["message"][8:])
        except Exception:
            continue
        for e in snap.get("mv") or []:
            if isinstance(e, list):
                e = {"t": e[0], "d": e[1], "h": e[2], "n": e[3], "c": "lib" if e[4] == "l" else "pris"}
            if not (e.get("t") and DATE_RE.match(e.get("d") or "")):
                continue
            k = "lib" if e.get("c") == "lib" else "pri"
            new.setdefault(e["d"], {})[(e["t"], e["h"], k, e["n"])] = {"t": e["t"], "d": e["d"], "h": e["h"], "k": k, "n": [e["n"]]}
    for d, mv in new.items():
        path = os.path.join(MOVES, d + ".json")
        old = []
        if os.path.exists(path):
            with open(path, encoding="utf-8") as f:
                old = json.load(f)
        have = {(m["t"], m["h"], m["k"], n) for m in old for n in m["n"]}
        add = [m for key, m in mv.items() if key not in have]
        if add:
            allm = sorted(old + add, key=lambda m: m["t"])[-MOVES_CAP:]
            with open(path, "w", encoding="utf-8") as f:
                json.dump(allm, f, ensure_ascii=False, separators=(",", ":"))
            print("mouvements obs1", d, "+", len(add))


# ===== Fil des messages des profils, un fichier par séance visée : replays/feed/<date>.json =====
FEED = os.path.join(OUT, "feed")
FEED_CAP = 2000                     # garde-fou par séance
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def archive_feed(msgs):
    os.makedirs(FEED, exist_ok=True)
    by = {}
    for m in msgs:
        if m["topic"] != "laressourcerie":
            continue
        d = (tag(m["message"]) or {}).get("d") or ""
        if not DATE_RE.match(d):        # message sans séance (alerte…) : rangé au jour où il a été envoyé
            d = datetime.fromtimestamp(m["time"], PARIS).strftime("%Y-%m-%d")
        by.setdefault(d, []).append({k: m[k] for k in ("id", "time", "title", "message")})
    for d, mv in by.items():
        path = os.path.join(FEED, d + ".json")
        old = []
        if os.path.exists(path):
            with open(path, encoding="utf-8") as f:
                old = json.load(f)
        have = {m["id"] for m in old}
        mv = [m for m in mv if m["id"] not in have]
        if mv:
            allm = sorted(old + mv, key=lambda m: m["time"])[-FEED_CAP:]
            with open(path, "w", encoding="utf-8") as f:
                json.dump(allm, f, ensure_ascii=False, separators=(",", ":"))
            print("fil", d, "+", len(mv))
    # en glissant : une séance passée sort de l'archive
    today = datetime.now(PARIS).strftime("%Y-%m-%d")
    dates = []
    for name in sorted(os.listdir(FEED)):
        if not name.endswith(".json") or name == "index.json":
            continue
        d = name[:-5]
        if d < today:
            os.remove(os.path.join(FEED, name))
        else:
            dates.append(d)
    with open(os.path.join(FEED, "index.json"), "w", encoding="utf-8") as f:
        json.dump(dates, f)


if __name__ == "__main__":
    sys.exit(main())
