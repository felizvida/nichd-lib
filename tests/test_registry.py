import importlib.util
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest
import zipfile

spec = importlib.util.spec_from_file_location("build_registry", Path(__file__).resolve().parents[1] / "scripts/build_registry.py")
registry = importlib.util.module_from_spec(spec)
spec.loader.exec_module(registry)


class RegistryTest(unittest.TestCase):
    def test_json_and_zip_preserve_version_aliases_and_active_scope(self):
        records = [
            {"id": "https://ror.org/example", "status": "active", "names": [{"value": "Université Example", "types": ["ror_display"], "lang": "en"}, {"value": "EXAMPLE", "types": ["acronym"]}], "types": ["education"], "locations": [{"geonames_details": {"name": "Example City", "country_name": "Example Country", "country_code": "XX", "lat": 12, "lng": 34}}]},
            {"id": "https://ror.org/inactive", "status": "inactive", "names": []},
        ]
        with tempfile.TemporaryDirectory() as folder:
            folder = Path(folder)
            source = folder / "source.json"
            source.write_text(json.dumps(records))
            archive = folder / "source.zip"
            with zipfile.ZipFile(archive, "w") as z:
                z.writestr("data.json", source.read_bytes())
            for i, input_file in enumerate([source, archive]):
                destination = folder / f"index-{i}.sqlite"
                self.assertEqual(registry.build(input_file, destination, "test-v2"), 1)
                with closing(sqlite3.connect(destination)) as db:
                    data = json.loads(db.execute("SELECT record FROM organizations").fetchone()[0])
                    self.assertEqual(data["referenceVersion"], "test-v2")
                    self.assertEqual(db.execute("SELECT alias FROM aliases ORDER BY alias").fetchall(), [("example",), ("universite example",)])
                    self.assertEqual(db.execute("SELECT version,length(sha256) FROM provenance").fetchone(), ("test-v2", 64))
                    self.assertEqual(json.loads(db.execute("SELECT record FROM countries").fetchone()[0])["lat"], 12)
                with self.assertRaises(ValueError):
                    registry.build(input_file, destination, "test-v2")
                module = (Path(__file__).resolve().parents[1] / "server/collaborator-matcher.mjs").as_uri()
                script = f'''import {{ localCollaboratorMatcher }} from {json.dumps(module)};
const match = localCollaboratorMatcher(new URL(process.argv[1]));
console.log(JSON.stringify([match("Université Example, Example Country"), match("No known institution")]));'''
                result = subprocess.run(["node", "--input-type=module", "-e", script, destination.as_uri()], check=True, capture_output=True, text=True)
                matched, unknown = json.loads(result.stdout)
                self.assertEqual(matched["node"]["id"], "country:XX")
                self.assertEqual(matched["organization"]["referenceVersion"], "test-v2")
                self.assertEqual(unknown["status"], "none")

    def test_rejects_wrong_schema_before_creating_output(self):
        with tempfile.TemporaryDirectory() as folder:
            source, destination = Path(folder) / "source.json", Path(folder) / "index.sqlite"
            source.write_text('[{"name": "v1 record"}]')
            with self.assertRaises(ValueError):
                registry.build(source, destination, "test")
            self.assertFalse(destination.exists())


if __name__ == "__main__":
    unittest.main()
