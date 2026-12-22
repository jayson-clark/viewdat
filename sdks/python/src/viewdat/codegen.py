"""What generated builders are made with: ``viewdat gen --lang python`` writes modules that import
from here. Your own code uses the builders it generates, or ``viewdat.node``; import this module
only in a generator of your own."""

from __future__ import annotations

from ._nodes import build_node

__all__ = ["build_node"]
