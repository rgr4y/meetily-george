use crate::database::models::DailyRollup;
use sqlx::SqlitePool;

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct MeetingSummaryRow {
    pub meeting_id: String,
    pub title: String,
    pub summary_text: Option<String>,
    pub key_points: Option<String>,
    pub action_items: Option<String>,
    pub decisions: Option<String>,
    pub duration: Option<f64>,
    pub created_at: String,
}

pub struct DailyRepository;

impl DailyRepository {
    /// Fetch all meeting summaries for a given date
    pub async fn get_meetings_for_date(
        pool: &SqlitePool,
        date: &str, // YYYY-MM-DD
    ) -> Result<Vec<MeetingSummaryRow>, sqlx::Error> {
        sqlx::query_as::<_, MeetingSummaryRow>(
            r#"
            SELECT
                m.id as meeting_id,
                m.title,
                sp.summary_text,
                sp.key_points,
                sp.action_items,
                sp.decisions,
                CAST((julianday(m.updated_at) - julianday(m.created_at)) * 24 * 60 * 60 AS REAL) as duration,
                m.created_at
            FROM meetings m
            LEFT JOIN summary_processes sp ON m.id = sp.meeting_id
            WHERE DATE(m.created_at) = ?
            ORDER BY m.created_at ASC
            "#,
        )
        .bind(date)
        .fetch_all(pool)
        .await
    }

    /// Insert or replace a daily rollup
    pub async fn upsert(pool: &SqlitePool, rollup: &DailyRollup) -> Result<(), sqlx::Error> {
        sqlx::query(
            r#"
            INSERT INTO dailies (id, date, summary, key_themes, action_items, decisions, 
                                 meeting_count, total_duration_seconds, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(date) DO UPDATE SET
                summary = excluded.summary,
                key_themes = excluded.key_themes,
                action_items = excluded.action_items,
                decisions = excluded.decisions,
                meeting_count = excluded.meeting_count,
                total_duration_seconds = excluded.total_duration_seconds,
                updated_at = excluded.updated_at
            "#,
        )
        .bind(&rollup.id)
        .bind(&rollup.date)
        .bind(&rollup.summary)
        .bind(&rollup.key_themes)
        .bind(&rollup.action_items)
        .bind(&rollup.decisions)
        .bind(rollup.meeting_count)
        .bind(rollup.total_duration_seconds)
        .bind(&rollup.created_at)
        .bind(&rollup.updated_at)
        .execute(pool)
        .await?;
        Ok(())
    }

    /// Get a daily rollup by date
    pub async fn get_by_date(
        pool: &SqlitePool,
        date: &str,
    ) -> Result<Option<DailyRollup>, sqlx::Error> {
        sqlx::query_as::<_, DailyRollup>("SELECT * FROM dailies WHERE date = ?")
            .bind(date)
            .fetch_optional(pool)
            .await
    }

    /// List recent daily rollups (ordered by date DESC)
    pub async fn list_recent(
        pool: &SqlitePool,
        limit: i64,
    ) -> Result<Vec<DailyRollup>, sqlx::Error> {
        sqlx::query_as::<_, DailyRollup>("SELECT * FROM dailies ORDER BY date DESC LIMIT ?")
            .bind(limit)
            .fetch_all(pool)
            .await
    }

    /// Delete a daily rollup by date
    pub async fn delete_by_date(pool: &SqlitePool, date: &str) -> Result<(), sqlx::Error> {
        sqlx::query("DELETE FROM dailies WHERE date = ?")
            .bind(date)
            .execute(pool)
            .await?;
        Ok(())
    }
}
