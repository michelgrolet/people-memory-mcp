"""A shared first name is not a resemblance. A typo or a reversed name still is."""

import os

import pytest

from people_memory.config import Settings
from people_memory.db import Database
from people_memory.repository import GraphRepository, _may_be_same_person, _name_similarity


@pytest.fixture
def repo() -> GraphRepository:
    url = os.environ.get("PEOPLE_MEMORY_TEST_DATABASE_URL")
    if not url:
        pytest.skip("PEOPLE_MEMORY_TEST_DATABASE_URL is not set")
    repository = GraphRepository(
        Database(
            Settings(
                database_url=url,
                api_token=None,
                enable_raw_sql=True,
                default_source="test",
                cors_origins=(),
            )
        )
    )
    with repository.db.connection() as conn:
        conn.execute(
            "truncate deleted_records, interactions, facts, edges, affiliations, identifiers, "
            "org_aliases, orgs, people restart identity cascade"
        )
    return repository


def test_a_long_shared_first_name_no_longer_asks() -> None:
    assert _name_similarity("Evangeline Marsh", "Evangeline Moreno") >= 0.78
    assert not _may_be_same_person("Evangeline Marsh", "Evangeline Moreno")


@pytest.mark.parametrize(
    ("stored", "incoming"),
    [
        ("Wren Halloway", "Wren Haloway"),
        ("Wren Halloway", "Halloway Wren"),
        ("Wren Halloway", "Wren Halloway Junior"),
    ],
)
def test_the_same_name_written_differently_still_asks(stored: str, incoming: str) -> None:
    assert _may_be_same_person(stored, incoming)
    assert _may_be_same_person(incoming, stored)


@pytest.mark.integration
def test_two_people_sharing_a_first_name_are_two_records(repo) -> None:
    repo.remember_person(full_name="Evangeline Marsh", confirmed_new=True, source="test")
    other = repo.remember_person(full_name="Evangeline Moreno", source="test")
    assert other["status"] == "created", other
    typo = repo.remember_person(full_name="Evangeline Marsch", source="test")
    assert typo["status"] == "needs_confirmation", typo
