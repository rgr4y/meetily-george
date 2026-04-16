#!/usr/bin/env python3
"""
CLI test harness for Daily Rollups (Epic 3.x)

Tests DB-level operations directly against the Meetily SQLite database.
No Tauri runtime needed — just opens the DB and runs queries.

Usage:
    python scripts/test_daily_rollups.py                    # run all tests
    python scripts/test_daily_rollups.py --db /path/to.db   # custom DB path
    python scripts/test_daily_rollups.py seed                # seed test data
    python scripts/test_daily_rollups.py test                # run assertions
    python scripts/test_daily_rollups.py get 2026-04-16      # get rollup for date
    python scripts/test_daily_rollups.py list                # list recent rollups
    python scripts/test_daily_rollups.py meetings 2026-04-16 # show meetings for date
    python scripts/test_daily_rollups.py cleanup             # remove seeded test data
"""

import argparse
import json
import os
import sqlite3
import sys
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

# Test data prefix so we can clean up without touching real data
TEST_PREFIX = "TEST_DAILY_"


def find_db() -> str:
    """Find the Meetily SQLite database."""
    candidates = [
        os.path.expanduser(
            "~/Library/Application Support/com.meetily.ai/meeting_minutes.sqlite"
        ),
        os.path.expanduser(
            "~/Library/Application Support/com.meetily.desktop/meeting_minutes.sqlite"
        ),
        os.path.expanduser(
            "~/Library/Application Support/com.meetily.dev/meeting_minutes.sqlite"
        ),
    ]
    for p in candidates:
        if os.path.exists(p):
            return p
    print("ERROR: Could not find Meetily database. Use --db to specify path.")
    print("Checked:")
    for p in candidates:
        print(f"  {p}")
    sys.exit(1)


def check_schema(conn: sqlite3.Connection) -> bool:
    """Verify the dailies table exists with expected columns."""
    cur = conn.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dailies'"
    )
    if not cur.fetchone():
        print("FAIL: 'dailies' table does not exist")
        return False

    cur = conn.execute("PRAGMA table_info(dailies)")
    columns = {row[1] for row in cur.fetchall()}
    expected = {
        "id", "date", "summary", "key_themes", "action_items",
        "decisions", "meeting_count", "total_duration_seconds",
        "created_at", "updated_at",
    }
    missing = expected - columns
    if missing:
        print(f"FAIL: Missing columns in dailies: {missing}")
        return False

    # Check unique index on date
    cur = conn.execute("PRAGMA index_list(dailies)")
    indexes = cur.fetchall()
    has_date_unique = any(
        row[2] == "sqlite_autoindex_dailies_2" or "date" in str(row) for row in indexes
    )
    print(f"  Schema OK — {len(columns)} columns, date unique constraint: {has_date_unique}")
    return True


def seed_test_data(conn: sqlite3.Connection) -> str:
    """Insert test meetings and a daily rollup. Returns the test date."""
    test_date = "2099-01-15"  # Far future so it won't collide with real data
    now = datetime.now(timezone.utc).isoformat()

    # Insert 3 meetings on the test date
    meetings = []
    for i in range(3):
        mid = f"{TEST_PREFIX}meeting_{i}"
        title = f"{TEST_PREFIX}Meeting {i+1}"
        created = f"{test_date}T{10+i}:00:00"
        conn.execute(
            "INSERT OR REPLACE INTO meetings (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
            (mid, title, created, created),
        )
        meetings.append(mid)

        # Insert summary_processes for each meeting
        conn.execute(
            """INSERT OR REPLACE INTO summary_processes 
               (meeting_id, status, created_at, updated_at, chunk_count, processing_time,
                summary_text, key_points, action_items, decisions)
               VALUES (?, 'completed', ?, ?, 0, 0.0, ?, ?, ?, ?)""",
            (
                mid, created, created,
                f"Summary for meeting {i+1}: discussed project updates.",
                json.dumps([f"Point {i+1}a", f"Point {i+1}b"]),
                json.dumps([f"Action {i+1}: follow up on deliverables"]),
                json.dumps([f"Decision {i+1}: approved new timeline"]),
            ),
        )

    # Insert 1 meeting on a different date (for isolation test)
    other_mid = f"{TEST_PREFIX}meeting_other"
    other_date = "2099-01-16"
    conn.execute(
        "INSERT OR REPLACE INTO meetings (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
        (other_mid, f"{TEST_PREFIX}Other Day Meeting", f"{other_date}T09:00:00", f"{other_date}T09:30:00"),
    )
    conn.execute(
        """INSERT OR REPLACE INTO summary_processes 
           (meeting_id, status, created_at, updated_at, chunk_count, processing_time,
            summary_text, key_points, action_items, decisions)
           VALUES (?, 'completed', ?, ?, 0, 0.0, ?, ?, ?, ?)""",
        (
            other_mid, f"{other_date}T09:00:00", f"{other_date}T09:30:00",
            "Other day summary",
            json.dumps(["Other point"]),
            json.dumps(["Other action"]),
            json.dumps(["Other decision"]),
        ),
    )

    # Insert a daily rollup for the test date
    rollup_id = f"{TEST_PREFIX}rollup_1"
    conn.execute(
        """INSERT OR REPLACE INTO dailies 
           (id, date, summary, key_themes, action_items, decisions,
            meeting_count, total_duration_seconds, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (
            rollup_id, test_date,
            "Test daily summary synthesizing 3 meetings about project updates.",
            json.dumps(["project updates", "timelines", "deliverables"]),
            json.dumps(["Action 1: follow up", "Action 2: review docs", "Action 3: schedule call"]),
            json.dumps(["Approved new timeline", "Budget increase approved"]),
            3, 3600.0, now, now,
        ),
    )

    conn.commit()
    print(f"  Seeded 3 meetings on {test_date}, 1 on {other_date}, 1 daily rollup")
    return test_date


def cleanup_test_data(conn: sqlite3.Connection):
    """Remove all test data."""
    conn.execute(f"DELETE FROM dailies WHERE id LIKE '{TEST_PREFIX}%'")
    conn.execute(f"DELETE FROM summary_processes WHERE meeting_id LIKE '{TEST_PREFIX}%'")
    conn.execute(f"DELETE FROM meetings WHERE id LIKE '{TEST_PREFIX}%'")
    conn.commit()
    print("  Cleaned up all test data")


def run_tests(conn: sqlite3.Connection):
    """Run the daily rollup test suite."""
    test_date = "2099-01-15"
    other_date = "2099-01-16"
    passed = 0
    failed = 0

    def check(name: str, condition: bool, detail: str = ""):
        nonlocal passed, failed
        if condition:
            print(f"  PASS  {name}")
            passed += 1
        else:
            print(f"  FAIL  {name}{' — ' + detail if detail else ''}")
            failed += 1

    # Test 1: Schema exists
    print("\n--- Schema ---")
    check("dailies table exists", check_schema(conn))

    # Test 4: get_by_date — hit
    print("\n--- get_by_date (hit) ---")
    cur = conn.execute("SELECT * FROM dailies WHERE date = ?", (test_date,))
    row = cur.fetchone()
    check("returns a row", row is not None)
    if row:
        cols = [d[0] for d in cur.description]
        rollup = dict(zip(cols, row))
        check("summary is non-empty", bool(rollup.get("summary")))
        check("meeting_count = 3", rollup.get("meeting_count") == 3)
        check("total_duration_seconds > 0", rollup.get("total_duration_seconds", 0) > 0)

        # Parse JSON fields
        themes = json.loads(rollup.get("key_themes") or "[]")
        actions = json.loads(rollup.get("action_items") or "[]")
        decs = json.loads(rollup.get("decisions") or "[]")
        check("key_themes is valid JSON array", isinstance(themes, list) and len(themes) > 0)
        check("action_items is valid JSON array", isinstance(actions, list) and len(actions) > 0)
        check("decisions is valid JSON array", isinstance(decs, list) and len(decs) > 0)

    # Test 5: get_by_date — miss
    print("\n--- get_by_date (miss) ---")
    cur = conn.execute("SELECT * FROM dailies WHERE date = ?", ("1900-01-01",))
    check("returns null for missing date", cur.fetchone() is None)

    # Test 6: list_recent
    print("\n--- list_recent ---")
    cur = conn.execute("SELECT * FROM dailies ORDER BY date DESC LIMIT 5")
    rows = cur.fetchall()
    check("returns rows", len(rows) > 0)
    if len(rows) >= 2:
        cols = [d[0] for d in cur.description]
        dates = [dict(zip(cols, r))["date"] for r in rows]
        check("ordered by date DESC", dates == sorted(dates, reverse=True))

    # Test 7: get_meetings_for_date
    print("\n--- get_meetings_for_date ---")
    cur = conn.execute(
        """SELECT m.id as meeting_id, m.title,
                  sp.summary_text, sp.key_points, sp.action_items, sp.decisions,
                  CAST((julianday(m.updated_at) - julianday(m.created_at)) * 24 * 60 * 60 AS REAL) as duration,
                  m.created_at
           FROM meetings m
           LEFT JOIN summary_processes sp ON m.id = sp.meeting_id
           WHERE DATE(m.created_at) = ?
           ORDER BY m.created_at ASC""",
        (test_date,),
    )
    meetings = cur.fetchall()
    cols = [d[0] for d in cur.description]
    check("3 meetings on test date", len(meetings) == 3, f"got {len(meetings)}")

    if meetings:
        m = dict(zip(cols, meetings[0]))
        check("has summary_text", m.get("summary_text") is not None)
        check("has key_points", m.get("key_points") is not None)
        check("has action_items", m.get("action_items") is not None)
        check("has decisions", m.get("decisions") is not None)

    # Verify date isolation
    cur = conn.execute(
        """SELECT m.id FROM meetings m WHERE DATE(m.created_at) = ?
           AND m.id LIKE ?""",
        (test_date, f"{TEST_PREFIX}%"),
    )
    check("date isolation — only test-date meetings", len(cur.fetchall()) == 3)

    cur = conn.execute(
        """SELECT m.id FROM meetings m WHERE DATE(m.created_at) = ?
           AND m.id LIKE ?""",
        (other_date, f"{TEST_PREFIX}%"),
    )
    check("date isolation — other date has 1 meeting", len(cur.fetchall()) == 1)

    # Test upsert (update path)
    print("\n--- upsert (update) ---")
    new_summary = "Updated summary after regeneration"
    now = datetime.now(timezone.utc).isoformat()
    conn.execute(
        """INSERT INTO dailies (id, date, summary, key_themes, action_items, decisions,
                                meeting_count, total_duration_seconds, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(date) DO UPDATE SET
               summary = excluded.summary,
               updated_at = excluded.updated_at""",
        (f"{TEST_PREFIX}rollup_2", test_date, new_summary, None, None, None, 3, 3600.0, now, now),
    )
    conn.commit()
    cur = conn.execute("SELECT summary, id FROM dailies WHERE date = ?", (test_date,))
    row = cur.fetchone()
    check("upsert updates summary", row[0] == new_summary)
    check("upsert preserves original id (conflict on date)", row[1] == f"{TEST_PREFIX}rollup_1",
          f"got id={row[1]}")

    # Check no duplicate dates
    cur = conn.execute("SELECT COUNT(*) FROM dailies WHERE date = ?", (test_date,))
    check("no duplicate date rows after upsert", cur.fetchone()[0] == 1)

    # Restore original for other tests
    conn.execute(
        "UPDATE dailies SET summary = ? WHERE date = ?",
        ("Test daily summary synthesizing 3 meetings about project updates.", test_date),
    )
    conn.commit()

    print(f"\n{'='*40}")
    print(f"Results: {passed} passed, {failed} failed")
    return failed == 0


def show_rollup(conn: sqlite3.Connection, date: str):
    """Display a daily rollup for a given date."""
    cur = conn.execute("SELECT * FROM dailies WHERE date = ?", (date,))
    row = cur.fetchone()
    if not row:
        print(f"No rollup found for {date}")
        return
    cols = [d[0] for d in cur.description]
    rollup = dict(zip(cols, row))
    print(f"\nDaily Rollup — {date}")
    print(f"{'='*50}")
    print(f"ID:        {rollup['id']}")
    print(f"Meetings:  {rollup['meeting_count']}")
    print(f"Duration:  {rollup['total_duration_seconds']:.0f}s")
    print(f"Created:   {rollup['created_at']}")
    print(f"Updated:   {rollup['updated_at']}")
    print(f"\nSummary:\n  {rollup['summary']}")
    for field in ("key_themes", "action_items", "decisions"):
        val = rollup.get(field)
        if val:
            items = json.loads(val)
            print(f"\n{field.replace('_', ' ').title()}:")
            for item in items:
                print(f"  • {item}")


def show_meetings(conn: sqlite3.Connection, date: str):
    """Show meetings for a date (same query the Rust repo uses)."""
    cur = conn.execute(
        """SELECT m.id as meeting_id, m.title,
                  sp.summary_text, sp.key_points, sp.action_items, sp.decisions,
                  CAST((julianday(m.updated_at) - julianday(m.created_at)) * 24 * 60 * 60 AS REAL) as duration,
                  m.created_at
           FROM meetings m
           LEFT JOIN summary_processes sp ON m.id = sp.meeting_id
           WHERE DATE(m.created_at) = ?
           ORDER BY m.created_at ASC""",
        (date,),
    )
    rows = cur.fetchall()
    cols = [d[0] for d in cur.description]
    if not rows:
        print(f"No meetings found for {date}")
        return
    print(f"\n{len(rows)} meeting(s) on {date}")
    print(f"{'='*50}")
    for row in rows:
        m = dict(zip(cols, row))
        print(f"\n  [{m['meeting_id'][:12]}...] {m['title']}")
        print(f"  Created: {m['created_at']}")
        if m.get("summary_text"):
            print(f"  Summary: {m['summary_text'][:80]}...")
        if m.get("duration"):
            print(f"  Duration: {m['duration']:.0f}s")


def list_rollups(conn: sqlite3.Connection, limit: int = 10):
    """List recent daily rollups."""
    cur = conn.execute("SELECT * FROM dailies ORDER BY date DESC LIMIT ?", (limit,))
    rows = cur.fetchall()
    cols = [d[0] for d in cur.description]
    if not rows:
        print("No daily rollups found")
        return
    print(f"\n{len(rows)} recent rollup(s)")
    print(f"{'='*50}")
    for row in rows:
        r = dict(zip(cols, row))
        print(f"  {r['date']}  |  {r['meeting_count']} meetings  |  {r['summary'][:60]}...")


def main():
    parser = argparse.ArgumentParser(description="Daily Rollups test harness")
    parser.add_argument("command", nargs="?", default="all",
                        choices=["all", "seed", "test", "cleanup", "get", "list", "meetings"],
                        help="Command to run")
    parser.add_argument("date", nargs="?", help="Date (YYYY-MM-DD) for get/meetings commands")
    parser.add_argument("--db", help="Path to Meetily SQLite database")
    parser.add_argument("--limit", type=int, default=10, help="Limit for list command")
    args = parser.parse_args()

    db_path = args.db or find_db()
    print(f"DB: {db_path}")
    conn = sqlite3.connect(db_path)

    try:
        if args.command == "seed":
            seed_test_data(conn)
        elif args.command == "test":
            success = run_tests(conn)
            sys.exit(0 if success else 1)
        elif args.command == "cleanup":
            cleanup_test_data(conn)
        elif args.command == "get":
            show_rollup(conn, args.date or datetime.now().strftime("%Y-%m-%d"))
        elif args.command == "list":
            list_rollups(conn, args.limit)
        elif args.command == "meetings":
            show_meetings(conn, args.date or datetime.now().strftime("%Y-%m-%d"))
        elif args.command == "all":
            print("\n[1/4] Checking schema...")
            if not check_schema(conn):
                sys.exit(1)
            print("\n[2/4] Seeding test data...")
            seed_test_data(conn)
            print("\n[3/4] Running tests...")
            success = run_tests(conn)
            print("\n[4/4] Cleaning up...")
            cleanup_test_data(conn)
            sys.exit(0 if success else 1)
    finally:
        conn.close()


if __name__ == "__main__":
    main()
