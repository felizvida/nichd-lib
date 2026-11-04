"""Build an optional local matcher index from an operator-supplied ROR v2 dump.

No download occurs. No papers, author identities, or directory data are read.
Country positions are medians of registry locations, not researcher locations.
"""
import argparse
import collections
from contextlib import closing
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import statistics
import unicodedata
import zipfile


def normalize(value):
    value = unicodedata.normalize("NFKD", value or "")
    value = re.sub("[\u0300-\u036f]", "", value).lower().replace("&", " and ")
    return re.sub("[^a-z0-9]+", " ", value).strip()


def build(source, destination, version):
    source, destination = Path(source), Path(destination)
    if destination.exists():
        raise ValueError("Output already exists; choose a new output file.")
    if zipfile.is_zipfile(source):
        with zipfile.ZipFile(source) as archive:
            names = [n for n in archive.namelist() if n.endswith(".json") and not n.startswith("__MACOSX/")]
            if len(names) != 1:
                raise ValueError("Supply a ROR v2 JSON file or a ZIP with exactly one JSON file.")
            records = json.loads(archive.read(names[0]))
    else:
        records = json.loads(source.read_text())
    if not isinstance(records, list) or any("names" not in r for r in records):
        raise ValueError("Expected a ROR v2 record array.")
    destination.parent.mkdir(parents=True, exist_ok=True)
    country_locations = collections.defaultdict(list)
    count = 0
    with closing(sqlite3.connect(destination)) as db, db:
        db.executescript("""
            CREATE TABLE organizations(id TEXT PRIMARY KEY, record TEXT NOT NULL);
            CREATE TABLE aliases(alias TEXT NOT NULL, id TEXT NOT NULL, words INTEGER NOT NULL, PRIMARY KEY(alias,id));
            CREATE TABLE countries(code TEXT PRIMARY KEY, record TEXT NOT NULL);
            CREATE TABLE provenance(version TEXT NOT NULL, sha256 TEXT NOT NULL);
        """)
        db.execute("INSERT INTO provenance VALUES (?,?)", (version, hashlib.sha256(source.read_bytes()).hexdigest()))
        for record in records:
            if record.get("status") != "active" or not record.get("id"):
                continue
            locations = [x.get("geonames_details", {}) for x in record.get("locations", [])]
            locations = [x for x in locations if isinstance(x.get("lat"), (int, float)) and isinstance(x.get("lng"), (int, float))]
            primary = locations[0] if locations else {}
            names = record["names"]
            main = next((n for kind, english in [("ror_display", True), ("label", True), ("ror_display", False)] for n in names if kind in n.get("types", []) and (not english or not n.get("lang") or n["lang"] == "en")), names[0] if names else {})
            organization = {"name": main.get("value", record["id"]), "country": primary.get("country_name", ""), "cc": primary.get("country_code", ""), "locations": locations, "types": record.get("types", []), "referenceVersion": version}
            db.execute("INSERT INTO organizations VALUES (?,?)", (record["id"], json.dumps(organization)))
            count += 1
            for name in names:
                types = set(name.get("types", []))
                words = normalize(name.get("value", "")).split()
                if not types.intersection({"ror_display", "label", "alias", "acronym"}) or not words or len(words) > 12 or (len(words) < 2 and not ("acronym" in types and len(words[0]) >= 4)):
                    continue
                db.execute("INSERT OR IGNORE INTO aliases VALUES (?,?,?)", (" ".join(words), record["id"], len(words)))
            for location in locations:
                if location.get("country_code"):
                    country_locations[location["country_code"]].append(location)
        for code, locations in country_locations.items():
            name = locations[0].get("country_name") or code
            record = {"name": name, "aliases": [normalize(name)], "lat": statistics.median(x["lat"] for x in locations), "lng": statistics.median(x["lng"] for x in locations)}
            db.execute("INSERT INTO countries VALUES (?,?)", (code, json.dumps(record)))
    return count


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("--version", required=True, help="Version identifier of your supplied ROR dump")
    parser.add_argument("--output", type=Path, default=Path("server/data/collaborator-ror.sqlite"))
    args = parser.parse_args()
    print(json.dumps({"organizations": build(args.source, args.output, args.version), "version": args.version}))
