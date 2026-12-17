"""Procedural polygon map generation for a Diplomacy-style variant map.

The terrain pipeline follows the polygon map generation approach described by
Red Blob Games (Amit Patel): Poisson-disc points, a Delaunay/Voronoi dual mesh,
noise-shaped land, coast-distance elevation, downslope rivers, moisture, and
biomes.  The generated world is then partitioned into land provinces and sea
zones with the same broad proportions as the standard Diplomacy board.
"""

__version__ = "1.0.0"
