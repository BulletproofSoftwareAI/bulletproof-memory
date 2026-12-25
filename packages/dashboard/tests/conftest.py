"""Make `app/` modules importable as top-level (matches container WORKDIR /app)."""
import os
import sys

import pytest

APP_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "app"))
if APP_DIR not in sys.path:
    sys.path.insert(0, APP_DIR)


@pytest.fixture(autouse=True)
def one_person_store(monkeypatch):
    """The fakes of these tests do not know the question whether a record has an owner (app/team.py).
    test_team_memory.py loads the module afresh, so there it is really asked."""
    import team

    async def no_owner(send):
        return False

    monkeypatch.setattr(team, "has_owners", no_owner)
