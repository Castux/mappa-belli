"""Deterministic, named random-number streams.

Using named streams keeps a seed reproducible even if the order in which the
generator performs its stages changes later.
"""

from __future__ import annotations

import hashlib
import random

import numpy as np


def _seed_from(seed: int, stream: str) -> int:
    digest = hashlib.sha256(f"{seed}:{stream}".encode("utf-8")).digest()
    return int.from_bytes(digest[:8], "little", signed=False)


def rng_for(seed: int, stream: str) -> random.Random:
    """Return a Python RNG for a named stage of the generator."""
    return random.Random(_seed_from(seed, stream))


def np_rng_for(seed: int, stream: str) -> np.random.Generator:
    """Return a NumPy RNG for a named stage of the generator."""
    return np.random.default_rng(_seed_from(seed, stream))
