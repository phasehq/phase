from unittest.mock import patch

import pytest


@pytest.fixture
def no_reference_checks():
    """For tests on stand-ins instead of a database: no reference is checked and
    nothing is locked. tests/test_reference_access.py tests both."""

    mutations = "backend.graphene.mutations"
    with patch(f"{mutations}.environment.ReferenceGuard"), patch(
        f"{mutations}.environment.RotatingSecret"
    ), patch(f"{mutations}.environment.transaction"), patch(
        f"{mutations}.syncing.ReferenceGuard"
    ), patch(f"{mutations}.syncing.transaction"):
        yield
