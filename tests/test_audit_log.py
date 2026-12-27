"""Every write leaves a line saying who wrote it; nobody can edit that line from the dashboard."""

import os

import pytest

from people_memory.config import Settings
from people_memory.db import Database
from people_memory.repository import GraphRepository

pytestmark = pytest.mark.integration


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


def _last(conn) -> dict:
    return conn.execute("select * from audit_log order by id desc limit 1").fetchone()


def test_insert_update_and_delete_are_logged_with_the_person_and_the_change(repo) -> None:
    with repo.db.connection() as conn:
        conn.execute("set pmm.source = 'test-import'")
        person_id = conn.execute(
            "insert into people (full_name, city) values ('Wren Halloway', 'Oslo') returning id"
        ).fetchone()["id"]
        line = _last(conn)
        assert (line["op"], line["subject"], line["source"]) == (
            "INSERT",
            "Wren Halloway",
            "test-import",
        )
        conn.execute("update people set city = 'Lisbon' where id = %s", (person_id,))
        line = _last(conn)
        assert line["changed"] == {"city": ["Oslo", "Lisbon"]}
        assert line["person_ids"] == [person_id]
        conn.execute("update people set updated_at = now() where id = %s", (person_id,))
        assert _last(conn)["id"] == line["id"], "an update that changes nothing leaves no line"
        conn.execute("delete from people where id = %s", (person_id,))
        deleted = conn.execute(
            "select old_data from audit_log where op = 'DELETE' and table_name = 'people' "
            "order by id desc limit 1"
        ).fetchone()
        assert deleted["old_data"]["city"] == "Lisbon"


def test_an_untagged_write_is_never_hidden(repo) -> None:
    with repo.db.connection() as conn:
        conn.execute("set application_name = 'something-else'")
        conn.execute("insert into people (full_name) values ('Alder Brennick')")
        line = _last(conn)
        assert (line["source"], line["app_name"]) == ("unknown", "something-else")


def test_the_dashboard_role_can_read_the_log_and_not_write_it(repo) -> None:
    with repo.db.connection() as conn:
        grants = conn.execute(
            "select has_table_privilege('authenticated', 'audit_log', 'select') as r, "
            "has_table_privilege('authenticated', 'audit_log', 'insert, update, delete') as w, "
            "has_table_privilege('anon', 'audit_log', 'select') as a"
        ).fetchone()
        assert (grants["r"], grants["w"], grants["a"]) == (True, False, False)
