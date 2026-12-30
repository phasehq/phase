import pytest

from api.utils.access.roles import VALID_ORG_PERMISSIONS, default_roles
from api.utils.tags import TagError, clean_tag_color, clean_tag_name


@pytest.mark.parametrize(
    ("raw", "name"),
    [
        ("database", "database"),
        ("  database ", "database"),
        ("payment \t gateway\n", "payment gateway"),
        ("t" * 64, "t" * 64),
    ],
)
def test_a_tag_name_is_trimmed_and_its_whitespace_collapsed(raw, name):
    assert clean_tag_name(raw) == name


@pytest.mark.parametrize("raw", [None, "", "  \n ", "t" * 65, "api,web"])
def test_a_tag_name_that_cannot_be_used_is_refused(raw):
    with pytest.raises(TagError):
        clean_tag_name(raw)


def test_a_tag_color_is_a_six_digit_hex_value_stored_in_lower_case():
    assert clean_tag_color(" #EF4444 ") == "#ef4444"
    for color in (None, "", "red", "#fff", "#ef44441", "ef4444"):
        with pytest.raises(TagError):
            clean_tag_color(color)


def test_tags_can_be_updated_and_deleted_by_roles_that_manage_the_organisation():
    assert VALID_ORG_PERMISSIONS["Tags"] == {"update", "delete"}
    granted = {name: role["permissions"]["Tags"] for name, role in default_roles.items()}
    assert granted == {
        "Owner": ["update", "delete"],
        "Admin": ["update", "delete"],
        "Manager": ["update", "delete"],
        "Developer": [],
        "Service": [],
    }
