"""PyInstaller entry shim for the sidecar.

PyInstaller runs this as a top-level script, so it must import the
``lambda_app.api`` package *as a package* (giving ``__main__.py`` a parent
package) — direct use of ``lambda_app/api/__main__.py`` would break its
relative import (``from .main import create_app``). This keeps the
``python -m lambda_app.api`` entry point untouched.
"""
from lambda_app.api.__main__ import main

if __name__ == "__main__":
    main()
