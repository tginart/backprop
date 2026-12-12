"""
Purpose: Describe immutable Parquet packs without a change to the SDK write path.
Input: The objects in one event directory and its daily manifests.
Output: A map from original segment keys to committed packs.
Note: A manifest follows the day's segments in key order. Old readers ignore
    both file extensions. Each revision adds one pack and never drops a source.
"""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import re

from .cache import ObjectCache


SEGMENT = re.compile(r"(\d{8})T\d{12}Z-[0-9a-f]{64}\.parquet")
MANIFEST_SUFFIX = "~packs.json"
MANIFEST = re.compile(r"\d{8}~packs\.json")
PACK = re.compile(r"\d{8}~v1-(\d+)-([0-9a-f]{64})\.pack")
MAX_FILES = 1024
MAX_PACK_BYTES = 8 * 1024 * 1024


@dataclass(frozen=True)
class Pack:
    """One committed object and the exact segment keys it replaces."""
    key: str
    sources: tuple[str, ...]
    created_s: int

    @property
    def digest(self) -> str:
        return self.key.rsplit("-", 1)[1].removesuffix(".pack")


def read_packs(objects, keys: list[str]) -> dict[str, Pack]:
    """
    Purpose: Find the packs that a reader can use for this scan.
    Input: The complete file list for one run.
    Output: One entry per covered key, even after source cleanup.
    Note: Read manifests after the list. A concurrent publication can add
        coverage but cannot invalidate an earlier revision.
    """
    covered = {}
    for key in keys:
        if MANIFEST.fullmatch(key.rsplit("/", 1)[-1]):
            for pack in decode_manifest(key, objects.get(key)):
                for source in pack.sources:
                    covered[source] = pack
    return covered


def decode_manifest(key: str, data: bytes) -> list[Pack]:
    """
    Purpose: Validate the version, integrity, scope and coverage of a manifest.
    Input: The daily manifest key and bytes from a single object version.
    Output: The append-only list of packs. Invalid metadata stops the scan.
    Note: A reader cannot assume that all original files still exist.
    """
    prefix, name = key.rsplit("/", 1)
    day = name[:8]
    doc = json.loads(data)
    items = doc["packs"]
    if (doc["version"] != 1 or doc["revision"] != len(items)
            or not items or doc["sha256"] != _digest(items)):
        raise ValueError(f"Invalid bucket manifest: {key}")
    packs = []
    seen = set()
    for revision, item in enumerate(items, 1):
        filename, sources, created_s = item
        match = PACK.fullmatch(filename)
        if (not match or not filename.startswith(day) or int(match[1]) != revision
                or type(created_s) is not int or created_s < 0
                or not 2 <= len(sources) <= MAX_FILES
                or sources != sorted(set(sources)) or seen.intersection(sources)
                or any(not SEGMENT.fullmatch(s) or not s.startswith(day)
                       for s in sources)):
            raise ValueError(f"Invalid pack in bucket manifest: {key}")
        seen.update(sources)
        packs.append(Pack(f"{prefix}/{filename}",
                          tuple(f"{prefix}/{s}" for s in sources), created_s))
    return packs


def encode_manifest(packs: list[Pack]) -> bytes:
    items = [[p.key.rsplit("/", 1)[1], [s.rsplit("/", 1)[1] for s in p.sources],
              p.created_s] for p in packs]
    return json.dumps({"version": 1, "revision": len(items), "packs": items,
                       "sha256": _digest(items)}, separators=(",", ":")).encode()


def fetch_pack(cache: ObjectCache, pack: Pack) -> Path:
    """Verify the cached bytes and retry a damaged cache entry from the bucket."""
    path = cache.cached_path(pack.key)
    if path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest() == pack.digest:
        return path
    data = cache.objects.get(pack.key)
    if hashlib.sha256(data).hexdigest() != pack.digest:
        raise ValueError(f"Invalid bucket pack checksum: {pack.key}")
    return cache.store(pack.key, data)


def _digest(items: list) -> str:
    return hashlib.sha256(json.dumps(items, separators=(",", ":")).encode()).hexdigest()
