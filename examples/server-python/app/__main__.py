import logging

# Before the app is imported, so its startup line ("viewdat: ... mode") is shown.
logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")

from .main import run  # noqa: E402

run()
