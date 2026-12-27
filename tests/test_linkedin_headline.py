"""A new job on LinkedIn is news, not a contradiction. Everything else still asks."""

import os

import pytest

from people_memory.config import Settings
from people_memory.db import Database
from people_memory.repository import GraphRepository

pytestmark = pytest.mark.integration

URL = "https://www.linkedin.com/in/wren-halloway"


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


def _wren(repo: GraphRepository, **extra) -> int:
    created = repo.remember_person(
        full_name="Wren Halloway",
        email="wren@example.invalid",
        current_org="Halloway & Sons",
        current_role="Clerk",
        linkedin_url=URL,
        confirmed_new=True,
        source="test",
        **extra,
    )
    assert created["status"] == "created", created
    return created["person"]["id"]


def test_a_new_job_is_applied_and_the_old_one_kept_in_the_summary(repo) -> None:
    person_id = _wren(repo, summary="Met at a workshop.")
    result = repo.remember_person(
        full_name="Wren Halloway",
        current_org="Brennick Labs",
        current_role="Director",
        linkedin_url=URL,
        source="linkedin",
    )
    assert result["status"] == "updated", result
    person = repo.get_person(person_id)
    assert (person["current_org"], person["current_role"]) == ("Brennick Labs", "Director")
    assert person["summary"] == (
        "Met at a workshop.\nPreviously Clerk at Halloway & Sons (LinkedIn)"
    )


def test_a_changed_profile_url_is_followed_and_the_old_one_still_matches(repo) -> None:
    person_id = _wren(repo)
    new_url = "https://www.linkedin.com/in/wren-h"
    result = repo.remember_person(
        full_name="Wren Halloway",
        email="wren@example.invalid",
        linkedin_url=new_url,
        source="linkedin",
    )
    assert result["status"] == "updated", result
    assert repo.get_person(person_id)["linkedin_url"] == new_url
    again = repo.remember_person(full_name="Wren Halloway", linkedin_url=URL, source="linkedin")
    assert again["person"]["id"] == person_id


def test_the_same_change_from_an_agent_still_asks(repo) -> None:
    _wren(repo)
    result = repo.remember_person(
        full_name="Wren Halloway",
        email="wren@example.invalid",
        current_org="Brennick Labs",
        source="agent",
    )
    assert result["status"] == "needs_confirmation", result


def test_another_conflicting_field_still_asks(repo) -> None:
    person_id = _wren(repo, city="Lisbon")
    result = repo.remember_person(
        full_name="Wren Halloway",
        linkedin_url=URL,
        current_org="Brennick Labs",
        city="Oslo",
        source="linkedin",
    )
    assert result["status"] == "needs_confirmation", result
    assert repo.get_person(person_id)["current_org"] == "Halloway & Sons"
