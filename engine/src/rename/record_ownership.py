"""Derived, indexed file ownership; JSON records remain the source of truth."""
import hashlib
import json
import os
import sqlite3
from contextlib import contextmanager
from pathlib import Path

from ..utils.utils import extract_record_entries


def key(path):
    return os.path.normcase(os.path.abspath(path))


def targets(entry):
    if isinstance(entry, str):
        return [entry]
    return [entry[k] for k in ('target', 'mirror') if entry.get(k)] if isinstance(entry, dict) else []


class OwnershipIndex:
    def __init__(self, directory):
        self.directory = Path(directory)

    @contextmanager
    def open(self):
        self.directory.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.directory / '.ownership.sqlite3')
        try:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, stamp TEXT, payload TEXT);
                CREATE TABLE IF NOT EXISTS sources (id TEXT, source TEXT, original TEXT);
                CREATE INDEX IF NOT EXISTS source_path ON sources(source);
                CREATE INDEX IF NOT EXISTS source_owner ON sources(id);
                CREATE TABLE IF NOT EXISTS outputs (id TEXT, source TEXT, path TEXT);
                CREATE INDEX IF NOT EXISTS output_path ON outputs(path);
                CREATE INDEX IF NOT EXISTS output_owner ON outputs(id);
            ''')
            known = dict(db.execute('SELECT id, stamp FROM records'))
            seen = set()
            with os.scandir(self.directory) as files:
                for file in files:
                    if not file.name.endswith('.json'):
                        continue
                    uid = file.name[:-5]
                    seen.add(uid)
                    stat = file.stat()
                    stamp = str((stat.st_mtime_ns, stat.st_ctime_ns, stat.st_size, stat.st_ino))
                    if known.get(uid) == stamp:
                        continue
                    raw = Path(file.path).read_text(encoding='utf-8')
                    record = json.loads(raw)  # Fail closed on damaged records.
                    if not isinstance(record, dict):
                        raise ValueError('执行记录格式无效：' + file.name)
                    db.execute('DELETE FROM sources WHERE id=?', (uid,))
                    db.execute('DELETE FROM outputs WHERE id=?', (uid,))
                    db.execute('INSERT OR REPLACE INTO records VALUES (?,?,?)', (uid, stamp, raw))
                    entries = extract_record_entries(record)
                    db.executemany('INSERT INTO sources VALUES (?,?,?)', [(uid, key(s), s) for s in entries])
                    db.executemany('INSERT INTO outputs VALUES (?,?,?)',
                                   [(uid, key(s), key(p)) for s, entry in entries.items() for p in targets(entry)])
            for uid in known.keys() - seen:
                for table in ('records', 'sources', 'outputs'):
                    db.execute(f'DELETE FROM {table} WHERE id=?', (uid,))
            db.commit()
            yield Ownership(db)
        finally:
            db.close()


class Ownership:
    def __init__(self, db):
        self.db = db

    def references(self, paths, exclude=None):
        """Return exact source/output claims, including legacy overlaps."""
        paths = sorted(set(map(key, paths)))
        rows = set()
        for offset in range(0, len(paths), 400):
            batch = paths[offset:offset + 400]
            params = ','.join('?' for _ in batch)
            for table, column in (('sources', 'source'), ('outputs', 'path')):
                rows.update((uid, source, path) for uid, source, path in self.db.execute(
                    f'SELECT id, source, {column} FROM {table} WHERE {column} IN ({params})', batch) if uid != exclude)
        return rows

    def matches(self, paths, exclude=None):
        return {(uid, source) for uid, source, _ in self.references(paths, exclude)}

    def records(self, claims):
        return {uid: json.loads(self.db.execute('SELECT payload FROM records WHERE id=?', (uid,)).fetchone()[0])
                for uid in {uid for uid, _ in claims}}

    def protected(self, roots, exclude):
        values = set()
        for root in roots:
            prefix = key(root).rstrip(os.sep) + os.sep
            for table, column in (('sources', 'source'), ('outputs', 'path')):
                values.update(row[0] for row in self.db.execute(
                    f'SELECT {column} FROM {table} WHERE id<>? AND {column}>=? AND {column}<?',
                    (exclude, prefix, prefix + '\uffff')))
        return values

    def fingerprint(self, claims):
        records = self.records(claims)
        return hashlib.sha256(json.dumps(records, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
